<?php

namespace Deepglot\Support;

use Deepglot\Api\Client;
use Deepglot\Config\Options;

/**
 * One non-autoloaded option selects the entire visible version and cursor.
 * No segment transient is changed during a switch. A cold reader can resolve
 * even an unchanged middle without making a translation request.
 */
final class TranslationBlocks
{
    private const CURSOR = 'deepglot_url_cache_invalidation_cursor';
    private const FENCE_COPY = 'deepglot_switch_tokens';

    private static function epoch(): int
    {
        return max(0, (int) (get_option(TranslationCache::LANGUAGE_EPOCHS_OPTION, [])['en'] ?? 0));
    }

    public static function englishGeneration(): ?string
    {
        $settings = get_option(Options::OPTION_KEY, []);
        $generation = $settings['target_language_generations']['en'] ?? null;
        return is_string($generation) && in_array('en', $settings['target_languages'] ?? [], true)
            ? $generation : null;
    }

    public static function retired(array $record): bool
    {
        return isset($record['blockEpoch']) && $record['blockEpoch'] !== self::epoch();
    }

    /** Retire only the old English overlay. The feed position belongs to every target. */
    public static function retirePreviousGeneration(string $identity): bool
    {
        $record = get_option(self::CURSOR, []);
        if (!is_array($record) || ($record['identity'] ?? '') !== $identity || !self::retired($record)) return true;
        return self::withWriter(static function () use ($record) {
            $next = $record;
            // Language absence can also mean a pause. Only the exact same
            // generation may replay its groups on reactivation.
            if (isset($record['blockGeneration'])) $next['resumeGeneration'] = $record['blockGeneration'];
            unset($next['blockReceipt'], $next['blockEpoch'], $next['blockGeneration'], $next['switching']);
            $next['blocks'] = [];
            return self::commit($record, $next);
        });
    }

    public static function values(array $record, ?array $keys = null): array
    {
        if (($record['blockEpoch'] ?? null) !== self::epoch() || empty($record['blocks'])) return [];
        $settings = get_option(Options::OPTION_KEY, []);
        $identity = Client::configurationIdentityFor(
            (string) ($settings['api_key'] ?? ''), (string) ($settings['api_base_url'] ?? Options::defaults()['api_base_url'])
        );
        if ($identity === '' || ($record['identity'] ?? '') !== $identity) return [];
        if (!isset($record['blocks']['pages'])) return $record['blocks'];
        $values = self::readPages($record['blocks']['pages'], $keys);
        if ($values !== null) return $values;
        // A request may have outlived two switches of the same bucket.
        // Discard the whole attempted read and resolve one current snapshot.
        $fresh = self::stored(self::CURSOR);
        if (!is_array($fresh) || ($fresh['identity'] ?? '') !== $identity
            || ($fresh['blockEpoch'] ?? null) !== self::epoch()) return [];
        if (!isset($fresh['blocks']['pages'])) return $fresh['blocks'] ?? [];
        return self::readPages($fresh['blocks']['pages'], $keys, true) ?? [];
    }

    private static function readPages(array $pages, ?array $keys, bool $fresh = false): ?array
    {
        $wanted = $keys === null ? null : array_fill_keys(array_map(static fn($key) => $key[0], $keys), true);
        $values = [];
        foreach ($pages as $prefix => $page) {
            if ($wanted !== null && !isset($wanted[$prefix])) continue;
            $json = '';
            for ($i = 0; $i < $page['count']; $i++) {
                $name = self::partName($prefix, $page['slot'], $i);
                $part = $fresh ? self::stored($name) : get_option($name, null);
                if (!is_string($part)) return null;
                $json .= $part;
            }
            if (hash('sha256', $json) !== $page['hash']) return null;
            $bucket = json_decode($json, true);
            if (!is_array($bucket)) return null;
            $values += $bucket;
        }
        return $values;
    }

    private static function partName(string $prefix, int $slot, int $part): string
    {
        return 'deepglot_group_' . $prefix . '_' . $slot . '_' . $part;
    }

    /**
     * Keep small snapshots inline. Large ones use two alternating slots per
     * digest prefix, with bounded option sizes. Never overwrite the referenced
     * slot. Only the single cursor compare-and-swap publishes the new pages.
     */
    private static function pack(array $prior, array &$visible, array &$finished): bool
    {
        if (strlen(serialize($finished)) <= 512 * 1024) return true;
        $buckets = [];
        foreach ($finished['blocks'] as $key => $value) $buckets[$key[0]][$key] = $value;
        $pages = [];
        foreach ($buckets as $prefix => $items) {
            ksort($items);
            $json = json_encode($items, JSON_UNESCAPED_SLASHES);
            if (!is_string($json)) return false;
            $hash = hash('sha256', $json);
            $old = $prior['blocks']['pages'][$prefix] ?? null;
            if (($old['hash'] ?? '') === $hash) {
                $pages[$prefix] = $old;
                continue;
            }
            $slot = 1 - ($old['slot'] ?? 1);
            $parts = str_split($json, 256 * 1024);
            foreach ($parts as $i => $part) {
                $name = self::partName($prefix, $slot, $i);
                update_option($name, $part, false);
                if (self::stored($name) !== $part) return false;
            }
            $pages[$prefix] = ['slot' => $slot, 'count' => count($parts), 'hash' => $hash];
        }
        $visible['blocks'] = $finished['blocks'] = ['pages' => $pages];
        return true;
    }

    /** get_option may still hold the state before another request committed. */
    private static function stored(string $name)
    {
        global $wpdb;
        if (!isset($wpdb->options) || !method_exists($wpdb, 'get_var')) return get_option($name, null);
        // phpcs:ignore WordPress.DB.DirectDatabaseQuery -- Check persisted state independently of the request cache.
        $raw = $wpdb->get_var($wpdb->prepare("SELECT option_value FROM {$wpdb->options} WHERE option_name = %s", $name));
        return $wpdb->last_error ? false : maybe_unserialize($raw);
    }

    /** The committed selection, not the copy this request may have read before a switch. False when unreadable. */
    public static function currentRecord()
    {
        $record = self::stored(self::CURSOR);
        return $record === null ? [] : $record;
    }

    /**
     * Digest prefix => token of the last switch of that text. Single values
     * are stored below the token their request started with. A request that
     * began earlier may finish, but its value has a name nobody reads anymore.
     * Kept beside the groups, so it survives an unreadable group page.
     */
    public static function fences(): array
    {
        $record = get_option(self::CURSOR, []);
        if (is_array($record) && is_array($record['fence'] ?? null)) return $record['fence'];
        // Lost, or rewritten by an older plugin version that does not know it.
        if ((!is_array($record) || !isset($record['blocks'])) && get_option(Client::BLOCK_OWNER, null) !== null) {
            $copy = get_option(self::FENCE_COPY, []);
            return is_array($copy) ? $copy : [];
        }
        return [];
    }

    public static function fenceKey(string $digest): string
    {
        // A collision of the shortened key only causes one additional miss.
        return substr($digest, 0, 12);
    }

    public static function currentProbe()
    {
        return self::stored(TranslationChain::PROBE);
    }

    private static function matchesStorage(array $record): bool
    {
        return (self::stored(self::CURSOR) ?? []) === $record;
    }

    /** Serialize every local writer, including regular edits after the refresh lease expired. */
    public static function withWriter(callable $apply): bool
    {
        $writer = fopen(__FILE__, 'rb');
        if (!$writer) return false;
        try {
            if (!flock($writer, LOCK_EX | LOCK_NB)) return false;
            $prior = get_option(self::CURSOR, []);
            return is_array($prior) && self::matchesStorage($prior) && $apply();
        } finally {
            fclose($writer);
        }
    }

    /**
     * Rocket can finish rendering old HTML after a successful purge. Check
     * storage again at its final write filter, bypassing request-local options.
     * Hold a shared lock through the file write (end of this PHP request).
     */
    public static function guardRocket(array $record): void
    {
        if (!defined('WP_ROCKET_CACHE_PATH') || !function_exists('add_filter')) return;
        static $pinned = false;
        if ($pinned) return;
        $pinned = true;
        add_filter('do_rocket_generate_caching_files', static function ($allow) use ($record) {
            static $reader = null;
            if (!$allow || $reader) return $allow;
            $handle = fopen(__FILE__, 'rb');
            if (!$handle || !flock($handle, LOCK_SH | LOCK_NB)) return false;
            // While a page is being switched, its old HTML must not be stored again.
            if (isset($record['switching']) || !self::matchesStorage($record)) {
                fclose($handle);
                return false;
            }
            $reader = $handle;
            return true;
        }, PHP_INT_MAX);
    }

    /**
     * Do not acknowledge a purge that an older Rocket writer could undo.
     * Once the group is visible, its superseded single values are only a
     * hazard: a lost or damaged group must become a miss, never an old text.
     */
    public static function publish(
        array $prior, array $visible, array $finished, Options $options, array $paths, array $superseded = []
    ): bool {
        $fence = self::fences();
        $token = bin2hex(random_bytes(4));
        foreach ($superseded as $digest) $fence[self::fenceKey($digest)] = $token;
        // Groups stored by an older plugin version have no token yet.
        foreach ($finished['blocks'] as $digest => $value) $fence[self::fenceKey((string) $digest)] ??= $token;
        $visible['fence'] = $finished['fence'] = $fence;
        if (!self::pack($prior, $visible, $finished)) return false;
        if (!$superseded) {
            if (!self::commit($prior, $visible)) return false;
        } else {
            // Rocket serves a stored page before WordPress starts. Remove the old
            // copies while every request still renders the old group. A failure
            // or an interruption up to here leaves one version everywhere.
            $switching = ['switching' => $token] + $prior;
            if (!self::commit($prior, $switching)) return false;
            if (($paths && !(new TranslationPageCache($options))->purge($paths, true))
                || !self::commit($switching, $visible)) {
                unset($prior['switching']);
                self::commit($switching, $prior);
                return false;
            }
        }
        update_option(self::FENCE_COPY, $fence, false);
        if (self::stored(self::FENCE_COPY) !== $fence) return false;
        if ($superseded && !(new TranslationCache())->deleteByDigests($superseded)) return false;
        if ($paths && !(new TranslationPageCache($options))->purge($paths, (bool) $superseded)) return false;
        return self::commit($visible, $finished);
    }

    /** Reject a late writer even if the refresh lease expired during the request. */
    public static function commit(array $prior, array $next): bool
    {
        global $wpdb;
        if ($prior === $next) return get_option(self::CURSOR, []) === $next;
        if (strlen(serialize($next)) > 1024 * 1024) return false;
        if (isset($wpdb->options) && method_exists($wpdb, 'update')) {
            if (!$prior && get_option(self::CURSOR, false) === false) {
                if (!add_option(self::CURSOR, $next, '', false)) return false;
            } else {
                // phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery -- Compare the complete prior receipt in the same write.
                $changed = $wpdb->update($wpdb->options,
                    ['option_value' => maybe_serialize($next)],
                    ['option_name' => self::CURSOR, 'option_value' => maybe_serialize($prior)],
                    ['%s'], ['%s', '%s']
                );
                wp_cache_delete(self::CURSOR, 'options');
                if ((int) $changed !== 1) return false;
            }
        } else {
            if (get_option(self::CURSOR, []) !== $prior) return false;
            update_option(self::CURSOR, $next, false);
        }
        return get_option(self::CURSOR, []) === $next;
    }

    private static function completeChain(array $block, string $id, string $path): bool
    {
        $generation = self::englishGeneration();
        if (!$generation || ($block['generation'] ?? null) !== $generation
            || !is_array($block['parts'] ?? null)
            || count($block['parts']) !== (int) ceil($block['count'] / 16)) return false;
        $bytes = 0;
        foreach (array_chunk($block['members'], 16) as $index => $members) {
            $part = [];
            foreach ($members as $member) {
                $bytes += strlen($member['value'] ?? '');
                if ($bytes > 256 * 1024) return false;
                $part[] = [$member['cacheKey'], isset($member['value']) ? hash('sha256', $member['value']) : 'source'];
            }
            $data = [$id, $path, $block['receipt'], $generation, $block['count'], $index, $part];
            if (($block['parts'][$index] ?? null) !== hash('sha256', json_encode($data, JSON_UNESCAPED_SLASHES))) return false;
        }
        return true;
    }

    public static function apply(array $batch, Options $options, string $identity, string $cursor): bool
    {
        $prior = get_option(self::CURSOR, []);
        if (!is_array($prior) || $identity === '' ||
            $identity !== Client::configurationIdentityFor($options->getApiKey(), $options->getApiBaseUrl())) return false;
        $same = ($prior['identity'] ?? '') === $identity;
        if (Client::cacheCursorFor($prior, $identity) !== $cursor) return false;
        if ($same && self::retired($prior)) return false;
        if ($cursor === '0' && ($prior['cursor'] ?? '0') !== '0') $same = false;
        $next = $same ? $prior : ['identity' => $identity, 'cursor' => '0'];
        $id = $batch['skippedTo'] ?? ($batch['entries'][0]['id'] ?? null);
        if (!is_string($id) || !preg_match('/^[1-9][0-9]{0,18}$/D', $id)
            || (string) (int) $id !== $id || (int) $id <= (int) $cursor) return false;
        if (isset($batch['skippedTo'])) {
            $pause = $batch['pausedGeneration'] ?? null;
            if ($pause !== null) {
                if (!is_string($pause) || !preg_match('/^[a-zA-Z0-9_-]{1,128}$/D', $pause)
                    || self::englishGeneration() !== null || isset($batch['retired'])) return false;
                $next['resumeGeneration'] = $pause;
            }
            if ($batch['entries'] !== [] || !is_bool($batch['hasMore'] ?? null)
                || (!$batch['hasMore'] && ($batch['retired'] ?? null) !== true && !$pause)) return false;
            unset($next['blockReceipt'], $next['switching']);
            if (get_option(Client::BLOCK_OWNER, null) === $identity) $next['blocks'] ??= [];
            $next['cursor'] = $id;
            if ($fence = self::fences()) $next['fence'] = $fence;
            return self::commit($prior, $next);
        }
        if (count($batch['entries']) !== 1) return false;
        $entry = $batch['entries'][0];
        $block = $entry['block'] ?? null;
        $path = $entry['urlPath'] ?? null;
        $chain = ($block['version'] ?? null) === 2;
        if (!is_array($block) || (!$chain && ($block['version'] ?? null) !== 1) || isset($entry['replacement'])
            || (!$chain && (isset($block['parts']) || isset($block['generation'])))
            || ($block['sourceLang'] ?? '') !== 'de' || ($entry['targetLang'] ?? '') !== 'en'
            || $options->getSourceLanguage() !== 'de' || !in_array('en', $options->getTargetLanguages(), true)
            || !is_string($path) || strlen($path) > 2048 || !preg_match('~^/en/(?:[a-zA-Z0-9_-]+/)*[a-zA-Z0-9_-]*$~D', $path)
            || preg_match('~^/en/wp-(admin|includes|json|content)(/|$)~i', $path)
            || !is_string($block['receipt'] ?? null) || !preg_match('/^[a-f0-9]{64}$/D', $block['receipt'])
            || !is_array($block['members'] ?? null) || !$block['members'] || count($block['members']) > ($chain ? 128 : 16)
            || ($block['count'] ?? 0) !== count($block['members'])) return false;

        $changes = [];
        foreach ($block['members'] as $index => $member) {
            $key = $member['cacheKey'] ?? null;
            if ($index !== count($changes) || !is_array($member) || !is_string($key)
                || !preg_match('/^[a-f0-9]{40}$/D', $key) || isset($changes[$key])) return false;
            if (array_key_exists('useSource', $member)) {
                if ($member['useSource'] !== true || array_key_exists('value', $member)) return false;
                $changes[$key] = true;
            } else {
                $value = $member['value'] ?? null;
                if (!is_string($value) || strlen($value) > 32000 || !preg_match('/[^\p{Z}\s]/u', $value)
                    || preg_match('/__DEEPGLOT_GLOSSARY_|__DGSEG_/i', $value)) return false;
                $changes[$key] = base64_encode($value);
            }
        }
        if ($chain && !self::completeChain($block, $id, $path)) return false;
        $existing = self::values($next);
        if (!empty($next['blocks']) && !$existing) return false;
        // Keep the old cursor until the exact page has been invalidated. An
        // interruption between the two commits replays the full page safely.
        if (get_option(Client::BLOCK_OWNER, null) !== $identity) {
            update_option(Client::BLOCK_OWNER, $identity, false);
            if (get_option(Client::BLOCK_OWNER, null) !== $identity) return false;
        }
        $next['blocks'] = $changes + $existing;
        $next['blockEpoch'] = self::epoch();
        $next['blockGeneration'] = self::englishGeneration();
        unset($next['resumeGeneration']);
        unset($next['blockReceipt'], $next['switching']);
        $finished = $next;
        $finished['cursor'] = $id;
        $finished['blockReceipt'] = $block['receipt'];
        return self::publish($prior, $next, $finished, $options, ['en' => [$path]], array_map('strval', array_keys($changes)));
    }
}
