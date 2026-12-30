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
    /** The same content as the position. Written first, read by a page only if the position is lost. */
    public const COPY = 'deepglot_cache_position_copy';
    private const FENCE_COPY = 'deepglot_switch_tokens';
    private const FENCE_KEY = 6;
    /** Far below the limit of the record, which also holds up to 512 KB of groups. */
    private const FENCE_LIMIT = 384 * 1024;
    /** No request that began before a switch is still running after this time. */
    private const FENCE_RESERVE = 2 * DAY_IN_SECONDS;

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
            unset($next['blockReceipt'], $next['blockEpoch'], $next['blockGeneration'], $next['switching'], $next['selected']);
            $next['blocks'] = [];
            return self::commit($record, $next);
        });
    }

    public static function values(array $record, ?array $keys = null): array
    {
        if (isset($record['announced'])) {
            // An earlier plugin version was just replacing these. Their new values may already have been seen.
            $digests = array_flip((array) $record['announced']);
            unset($record['announced']);
            return array_diff_key(self::values($record, $keys), $digests);
        }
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
        $fresh = self::committed();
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
    public static function stored(string $name)
    {
        global $wpdb;
        if (!isset($wpdb->options) || !method_exists($wpdb, 'get_var')) return get_option($name, null);
        $raw = self::raw($name);
        return $raw === false ? false : maybe_unserialize($raw);
    }

    /** @return string|null|false Stored text of an option, null if there is no row, false if it cannot be read. */
    private static function raw(string $name)
    {
        global $wpdb;
        // phpcs:ignore WordPress.DB.DirectDatabaseQuery -- Check persisted state independently of the request cache.
        $raw = $wpdb->get_var($wpdb->prepare("SELECT option_value FROM {$wpdb->options} WHERE option_name = %s", $name));
        return $wpdb->last_error ? false : $raw;
    }

    /** The committed selection, not the copy this request may have read before a switch. False when unreadable. */
    public static function currentRecord()
    {
        $record = self::stored(self::CURSOR);
        return $record === null ? [] : $record;
    }

    /**
     * The position a page is rendered with. If it is lost or damaged, its copy
     * takes over: it is written before the position and therefore never older
     * than what a visitor has seen. It also holds all texts of a switch that
     * was about to become visible, so that neither the selection nor the
     * edition alone decides. An intact position costs no additional query.
     */
    public static function record()
    {
        return self::orCopy(get_option(self::CURSOR, []), static fn(string $name) => get_option($name, null));
    }

    /** The same from the database, independently of what this request has read before. */
    public static function committed()
    {
        return self::orCopy(self::currentRecord(), [self::class, 'stored']);
    }

    private static function orCopy($record, callable $read)
    {
        // Without an owner there was never a group, and nothing but single values.
        if ((is_array($record) && $record) || $read(Client::BLOCK_OWNER) === null) return $record;
        $copy = $read(self::COPY);
        if (!is_array($copy) || !$copy) return $record;
        // It speaks only for this site and this language generation, like an edition.
        $generation = self::englishGeneration();
        if (isset($copy['site']) && $copy['site'] !== TranslationEditions::site()
            || isset($copy['blockGeneration'], $generation) && $copy['blockGeneration'] !== $generation) return $record;
        return ['copied' => true] + $copy;
    }

    /**
     * Switches whose replaced single values may still exist, oldest first:
     * [token, first use, last use, short keys of the switched texts].
     *
     * Single values are stored below the token their request started with. A
     * request that began before a switch may finish, but its value has a name
     * nobody reads anymore. Kept beside the groups, so this survives an
     * unreadable group page. Null if this installation has not switched yet.
     */
    public static function fences(): ?array
    {
        $record = self::record();
        if (is_array($record) && is_array($record['fence'] ?? null)) return $record['fence'];
        // Lost, or rewritten by an older plugin version that does not know it.
        if (get_option(Client::BLOCK_OWNER, null) !== null) {
            $copy = get_option(self::FENCE_COPY, null);
            return is_array($copy) ? $copy : null;
        }
        return null;
    }

    /** Token of the last switch of this text. Empty if none can matter anymore. */
    public static function fenceToken(array $fence, string $digest, string $targetLang): string
    {
        // Every text of a page asks for the same list. Index it once.
        static $source = [];
        static $tokens = [];
        if ($fence !== $source) {
            $tokens = [];
            for ($i = count($fence) - 1; $i >= 0; $i--) {
                [$token, , , $keys] = $fence[$i];
                $tokens += array_fill_keys($keys === '*' ? ['*'] : str_split($keys, self::FENCE_KEY), $token);
            }
        }
        $source = $fence;
        return $tokens[self::fenceKey($digest)] ?? ($targetLang === 'en' ? $tokens['*'] ?? '' : '');
    }

    private static function fenceKey(string $digest): string
    {
        // 36 bits. A collision only causes one additional miss.
        return substr(base64_encode((string) hex2bin(substr($digest, 0, 10))), 0, self::FENCE_KEY);
    }

    /**
     * Add one switch. The list has a fixed upper bound and can never stop later
     * corrections: a switch is forgotten once every value written before it has
     * expired. If there are too many within that time, the older ones are
     * replaced by one token for all English single values. These are then
     * requested once more, which is slower but never shows an old text.
     */
    private static function fence(array $fence, array $digests): array
    {
        $now = time();
        $fence = array_values(array_filter($fence, static fn($entry) => $entry[2] > $now - TranslationCache::TTL - self::FENCE_RESERVE));
        $keys = array_values(array_unique(array_map([self::class, 'fenceKey'], $digests)));
        if (!$keys) return $fence;
        // Switches of different texts share a token for up to one day. A text
        // that is switched again always needs a new one.
        $last = $fence ? $fence[count($fence) - 1] : null;
        if ($last && $last[3] !== '*' && $last[1] > $now - DAY_IN_SECONDS && $last[1] <= $now
            && !array_intersect_key(array_flip($keys), array_flip(str_split($last[3], self::FENCE_KEY)))) {
            $fence[count($fence) - 1] = [$last[0], $last[1], $now, $last[3] . implode('', $keys)];
        } else {
            $fence[] = [bin2hex(random_bytes(4)), $now, $now, implode('', $keys)];
        }
        if (strlen(serialize($fence)) > self::FENCE_LIMIT) $fence = [[bin2hex(random_bytes(4)), $now, $now, '*']];
        return $fence;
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
            // A request may have started before the first position existed. Lost since then, it is no new beginning.
            return is_array($prior) && self::matchesStorage($prior) && !self::awaitsRepair($prior)
                && self::alignCopy($prior) && TranslationEditions::settle($prior) && $apply();
        } finally {
            fclose($writer);
        }
    }

    /**
     * Lost after repair() has looked: pages already show the copy. The next
     * run brings it back. Until then the feed must not start from the beginning.
     *
     * @param mixed $record What this request has read as the position.
     */
    public static function awaitsRepair($record): bool
    {
        if ($record !== []) return !is_array($record);
        $copy = self::stored(self::COPY);
        // A group without an edition is visible before the position reaches its event.
        return is_array($copy) && (self::reach($copy) > 0 || !empty($copy['blocks']));
    }

    /** Before a writer decides anything, the copy names the same state as the intact position. */
    private static function alignCopy(array $prior): bool
    {
        global $wpdb;
        if (!$prior || !isset($wpdb->options) || !method_exists($wpdb, 'get_var') || !method_exists($wpdb, 'update')) return true;
        $copy = self::stored(self::COPY);
        // Announced edits stay known until the position names them.
        if (is_array($copy)) unset($copy['announced']);
        return $copy === $prior || self::write(self::COPY, $prior, $prior);
    }

    /**
     * The position a persistent object cache still gives to every visitor. What
     * only this request remembers says nothing about them: they may have seen a
     * later state since it was read.
     */
    private static function sharedRecord(): array
    {
        if (!function_exists('wp_using_ext_object_cache') || !wp_using_ext_object_cache()) return [];
        // Depending on its version, WordPress then never asks for the value.
        if (isset(((array) wp_cache_get('notoptions', 'options', true))[self::CURSOR])) return [];
        $record = maybe_unserialize(wp_cache_get(self::CURSOR, 'options', true));
        return is_array($record) ? $record : [];
    }

    /**
     * Bring back a lost or damaged position before the feed is read. Without
     * it no event could be applied anymore, or all of them would be replayed
     * from the start and pages would show older texts meanwhile.
     *
     * Visitors see what a shared object cache still knows, and the copy as soon
     * as it forgets. The later of both is restored: forwards is always
     * complete, back never happens. What this request has read before does not
     * count. Only if neither exists does the feed start again. A running writer
     * is never disturbed: it holds the lock, and a row is only replaced if it
     * still has the damaged content.
     *
     * @return bool False if the position is still lost or damaged. No event may be read then.
     */
    public static function repair(): bool
    {
        global $wpdb;
        if (!isset($wpdb->options) || !method_exists($wpdb, 'get_var') || !method_exists($wpdb, 'update')) return true;
        $record = self::stored(self::CURSOR);
        $intact = is_array($record);
        // A stale object cache would make every writer give up.
        if ($intact && get_option(self::CURSOR, []) !== $record) TranslationCache::forgetCursor();
        $writer = fopen(__FILE__, 'rb');
        if (!$writer) return $intact;
        try {
            // Also a visitor whose page is being stored holds this lock.
            if (!flock($writer, LOCK_EX | LOCK_NB)) return $intact;
            $raw = self::raw(self::CURSOR);
            // WordPress reports an empty value like a missing row.
            if ($raw === null && method_exists($wpdb, 'get_row')
                // phpcs:ignore WordPress.DB.DirectDatabaseQuery -- Check persisted state independently of the request cache.
                && $wpdb->get_row($wpdb->prepare("SELECT option_value FROM {$wpdb->options} WHERE option_name = %s", self::CURSOR))) $raw = '';
            if ($raw === false || $wpdb->last_error) return false;
            $record = maybe_unserialize($raw);
            // An empty position is only a beginning. Its first event may have ended after the copy.
            if (is_array($record) && ($record || !self::awaitsRepair($record))) {
                self::keepCopy($record);
                return true;
            }
            $known = self::sharedRecord();
            $copy = self::stored(self::COPY);
            // Not readable right now. A damaged copy, however, never becomes readable again.
            if ($copy === false && self::raw(self::COPY) === false) return false;
            // Before its first event has ended, a position names no service yet.
            if (is_array($copy) && (!isset($known['identity']) || (($copy['identity'] ?? null) === ($known['identity'] ?? null)
                && self::reach($copy) >= self::reach($known)))) $known = $copy;
            // A new installation, or nothing is left. No writer could work with what a cache still claims.
            if (!$known && $raw === null) {
                TranslationCache::forgetCursor();
                return true;
            }
            // Without a position, pages may already show an edition whose switch
            // was interrupted. The restored one must not take it back.
            if (!TranslationEditions::settle([])) return false;
            $known = self::withoutAnnounced($known);
            if ($known === null) return false;
            if ($known) {
                $known = self::markReplay($known + ['cursor' => '0']);
                // Pages use the copy until the position is back, and after another loss.
                if (!self::write(self::COPY, $known)) return false;
            }
            if ($raw !== null) {
                // phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery -- Replace exactly the damaged content.
                $wpdb->update($wpdb->options, ['option_value' => maybe_serialize($known)],
                    ['option_name' => self::CURSOR, 'option_value' => $raw], ['%s'], ['%s', '%s']);
            } elseif (method_exists($wpdb, 'query')) {
                // add_option() would replace a row that another server has just stored.
                // phpcs:ignore WordPress.DB.DirectDatabaseQuery -- Only if there is still no row.
                $wpdb->query($wpdb->prepare("INSERT IGNORE INTO {$wpdb->options} (option_name, option_value, autoload) VALUES (%s, %s, 'no')",
                    self::CURSOR, maybe_serialize($known)));
            }
            TranslationCache::forgetCursor();
            return is_array(self::stored(self::CURSOR));
        } finally {
            fclose($writer);
        }
    }

    /** The first copy after an update of the plugin, or after an older version wrote the position. */
    private static function keepCopy(array $record): void
    {
        if (!$record) return;
        TranslationEditions::nameService($record);
        $settings = get_option(Options::OPTION_KEY, []);
        // Name the service of a group that an older version stored. See adopt().
        if (isset($record['blockGeneration'], $record['identity']) && !isset($record['service'])
            && $record['identity'] === Client::configurationIdentityFor((string) ($settings['api_key'] ?? ''), self::serviceUrl())) {
            if (get_option(self::CURSOR, []) === $record) self::commit($record, $record + ['service' => self::service()]);
            return;
        }
        self::alignCopy($record);
    }

    private static function serviceUrl(): string
    {
        $settings = get_option(Options::OPTION_KEY, []);
        return (string) ($settings['api_base_url'] ?? Options::defaults()['api_base_url']);
    }

    /** Identifies the service without the key. */
    public static function service(): string
    {
        return Client::configurationIdentityFor('any key', self::serviceUrl());
    }

    /**
     * Without a position, pages show the copy and the selection. Neither may
     * then go back to a state that was read before the loss. The condition and
     * the write are therefore one statement: it does nothing if the row of the
     * position is gone or changed, and holds that row until it has written.
     *
     * @param mixed $value
     * @param array $position Write only while exactly this position is stored. Empty: write in any case.
     */
    public static function write(string $name, $value, array $position = []): bool
    {
        global $wpdb;
        // Before the write: afterwards a cache could still show the state it replaces.
        TranslationCache::forget($name);
        $done = false;
        if ($position && isset($wpdb->options) && method_exists($wpdb, 'query')) {
            // phpcs:ignore WordPress.DB.DirectDatabaseQuery -- Compare the position byte by byte in the same write, whatever character set the table has.
            $done = $wpdb->query($wpdb->prepare("INSERT INTO {$wpdb->options} (option_name, option_value, autoload)
                SELECT %s, %s, 'no' FROM {$wpdb->options} AS stored_position
                WHERE stored_position.option_name = %s AND CAST(CONVERT(stored_position.option_value USING utf8mb4) AS BINARY) = CAST(CONVERT(%s USING utf8mb4) AS BINARY)
                LOCK IN SHARE MODE
                ON DUPLICATE KEY UPDATE option_value = VALUES(option_value)",
                $name, maybe_serialize($value), self::CURSOR, maybe_serialize($position)));
            // Only busy: the next run tries again. The server may answer in any language.
            $error = $done === false && ($wpdb->dbh ?? null) instanceof \mysqli ? mysqli_errno($wpdb->dbh) : 0;
            if (in_array($error, [1205, 1213, 2006, 2013], true)) return false;
            if ($done === false && preg_match('/deadlock|lock wait|gone away|lost connection/i', (string) $wpdb->last_error)) return false;
        }
        // Another request may have remembered the former state, or that there is none, right before the write.
        if ($done !== false) TranslationCache::forget($name);
        if ($done === false) {
            // This database does not know the statement. Check right before the
            // write, and rather leave the copy ahead than take it back.
            $before = $position ? get_option($name, null) : null;
            if ($position && !self::matchesStorage($position)) return false;
            if ($name === self::COPY && is_array($before) && self::reach($before) > self::reach($value)) return true;
            update_option($name, $value, false);
        }
        return self::stored($name) === $value;
    }

    /** Last event whose texts a page shows with this record. */
    private static function reach(array $record): int
    {
        return max((int) ($record['cursor'] ?? 0), (int) ($record['selected'] ?? 0));
    }

    /**
     * A new key for the same project, or back to the previous key. A language
     * generation belongs to exactly one project, so the same one from the same
     * service proves that position and groups are still right. A copy of the
     * service at another address may count its events differently. Without this
     * proof the feed of the new key starts from the beginning, and nothing of
     * the old state is shown.
     */
    public static function adoptable($record, string $identity): bool
    {
        $generation = self::englishGeneration();
        return is_array($record) && $identity !== '' && $generation && ($record['blockGeneration'] ?? null) === $generation
            && isset($record['identity'], $record['blockEpoch']) && ($record['service'] ?? null) === self::service()
            && ($record['identity'] !== $identity || $record['blockEpoch'] !== self::epoch());
    }

    public static function adopt(array $record, string $identity): bool
    {
        $adopted = self::withWriter(static function () use ($record, $identity): bool {
            if (get_option(self::CURSOR, []) !== $record) return false;
            $next = ['identity' => $identity, 'blockEpoch' => self::epoch()] + $record;
            unset($next['switching'], $next['selected']);
            return self::commit($record, $next);
        });
        if ($adopted) update_option(Client::BLOCK_OWNER, $identity, false);
        return $adopted;
    }

    /**
     * Without a group, single edits are stored before the position names them.
     * If it is lost in between, pages may already show an edit. The copy therefore lists them,
     * so that a restored position does not bring the replaced text back.
     */
    public static function announceEdits(array $prior, array $digests): bool
    {
        global $wpdb;
        if (!$prior || !isset($wpdb->options) || !method_exists($wpdb, 'update')) return true;
        return self::write(self::COPY, ['announced' => $digests] + $prior, $prior);
    }

    /** @return array|null Null if a replaced value could not be removed. */
    private static function withoutAnnounced(array $record): ?array
    {
        $digests = $record['announced'] ?? null;
        unset($record['announced']);
        if (!is_array($digests)) return $record;
        if (!(new TranslationCache())->forgetEdits($digests, $record)) return null;
        $blocks = self::values($record);
        if (!$blocks) return $record;
        $next = $finished = ['blocks' => array_diff_key($blocks, array_flip($digests))] + $record;
        // Unreadable groups are requested again. That is slower, but never old.
        return self::pack($record, $next, $finished) ? $next : ['blocks' => []] + $record;
    }

    /**
     * Rocket can finish rendering old HTML after a successful purge. Check
     * storage again at its final write filter, bypassing request-local options.
     * Hold a shared lock through the file write (end of this PHP request).
     */
    public static function guardRocket($record): void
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
            if (!self::storable($record)) {
                fclose($handle);
                return false;
            }
            $reader = $handle;
            return true;
        }, PHP_INT_MAX);
    }

    /** Whether a page rendered with this record may be stored now. Reads the database, so ask only right before storing it. */
    public static function storable($record): bool
    {
        // While a page is being switched, its old HTML must not be stored again.
        // A damaged position says nothing about what the page was rendered with.
        if (!is_array($record) || isset($record['switching']) || !self::matchesStorage($record)) return false;
        // Without a position, only a site that never had a group may store pages.
        // If the copy or an owner exists, the position is lost: visitors may by
        // now see a selection that this page was rendered without.
        return $record || (self::stored(self::COPY) === null && self::stored(Client::BLOCK_OWNER) === null);
    }

    /**
     * Do not acknowledge a purge that an older Rocket writer could undo.
     * Once the group is visible, its superseded single values are only a
     * hazard: a lost or damaged group must become a miss, never an old text.
     *
     * @param callable|null $select Stores beside the editions what this commit makes visible.
     * @param callable|null $store  Replaces single values, only after the commit.
     */
    public static function publish(
        array $prior, array $visible, array $finished, Options $options, array $paths, array $superseded = [],
        ?callable $select = null, ?callable $store = null
    ): bool {
        $known = self::fences();
        // Groups stored by an older plugin version have no token yet, even if a list exists.
        // A retry of the same values keeps its token, or it would fill the list.
        $before = self::values($prior);
        $changed = array_filter($superseded, static fn($digest) => ($before[$digest] ?? null) !== $finished['blocks'][$digest]);
        $fence = self::fence($known ?? [], !isset($prior['fence'])
            ? array_map('strval', array_keys($finished['blocks'] + array_flip($superseded))) : $changed);
        $visible['fence'] = $finished['fence'] = $fence;
        if (!self::pack($prior, $visible, $finished)) return false;
        if (!$superseded && !$select) {
            if (!self::commit($prior, $visible)) return false;
        } else {
            // Rocket serves a stored page before WordPress starts. Remove the old
            // copies while every request still renders the old group. A failure
            // or an interruption up to here leaves one version everywhere.
            $switching = ['switching' => true] + $prior;
            if (!self::commit($prior, $switching)) return false;
            // The durable selection comes last before the commit that names its
            // event. From the first visible text on, a lost position or a
            // damaged group page can therefore only lead to the same edition.
            if ($select) $visible['selected'] = (int) $finished['cursor'];
            if (($paths && !(new TranslationPageCache($options))->purge($paths, (bool) $superseded))
                || !self::announceOwner() || ($select && !$select($prior))
                || !self::commit($switching, $visible)) {
                // Not visible: a later loss must not bring this edition up. Until
                // that is certain, the mark stays and Rocket stores no page.
                $stored = self::currentRecord();
                // If the position was lost meanwhile, its copy may already be shown.
                if (is_array($stored) && $stored && TranslationEditions::settle($stored)) {
                    unset($prior['switching']);
                    self::commit($switching, $prior);
                }
                return false;
            }
        }
        // Only now: an owner without any group means that an older plugin version
        // dropped it, and the whole feed would be replayed after a failed switch.
        // An interruption right here is repaired by the retry of this page.
        $owner = $finished['identity'];
        if (get_option(Client::BLOCK_OWNER, null) !== $owner) {
            update_option(Client::BLOCK_OWNER, $owner, false);
            if (get_option(Client::BLOCK_OWNER, null) !== $owner) return false;
        }
        TranslationCache::forget(self::FENCE_COPY);
        update_option(self::FENCE_COPY, $fence, false);
        if (self::stored(self::FENCE_COPY) !== $fence) return false;
        if ($select && !TranslationEditions::settle($visible)) return false;
        if ($superseded && !(new TranslationCache())->deleteByDigests($superseded)) return false;
        if ($store && !$store()) return false;
        if ($paths && !(new TranslationPageCache($options))->purge($paths, (bool) $superseded)) return false;
        return self::commit($visible, $finished);
    }

    /**
     * If the position is lost right after the first switch, readers must know
     * that there may be a selection, or a copy of the position. This is not yet
     * the owner of any group, so a failed switch does not replay the feed.
     */
    private static function announceOwner(): bool
    {
        if (get_option(Client::BLOCK_OWNER, null) !== null) return true;
        update_option(Client::BLOCK_OWNER, 'switching', false);
        return self::stored(Client::BLOCK_OWNER) !== null;
    }

    /**
     * The service no longer offers the page of an interrupted switch, for
     * example after a new key. Every request still shows the old version, so
     * Rocket may store pages again. A running switch holds the writer lock.
     */
    public static function endInterruptedSwitch(): void
    {
        $record = get_option(self::CURSOR, []);
        if (!is_array($record) || !isset($record['switching'])) return;
        self::withWriter(static function () use ($record): bool {
            $next = $record;
            unset($next['switching']);
            return self::commit($record, $next);
        });
    }

    /** Reject a late writer even if the refresh lease expired during the request. */
    public static function commit(array $prior, array $next): bool
    {
        global $wpdb;
        if ($prior === $next) return get_option(self::CURSOR, []) === $next;
        if (strlen(serialize($next)) > 1024 * 1024) return false;
        if (isset($wpdb->options) && method_exists($wpdb, 'update')) {
            // First the copy: if the position is lost at any time after this
            // write, the copy is never older than what a visitor has seen.
            $before = self::stored(self::COPY);
            $announced = is_array($before) && isset($before['announced']) ? ['announced' => $before['announced']] : [];
            if (!self::write(self::COPY, $next, $prior)) return false;
            if (!$prior && get_option(self::CURSOR, false) === false) {
                $changed = add_option(self::CURSOR, $next, '', false);
            } else {
                // phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery -- Compare the complete prior receipt in the same write.
                $changed = $wpdb->update($wpdb->options,
                    ['option_value' => maybe_serialize($next)],
                    ['option_name' => self::CURSOR, 'option_value' => maybe_serialize($prior)],
                    ['%s'], ['%s', '%s']
                );
                wp_cache_delete(self::CURSOR, 'options');
            }
            if ((int) $changed !== 1) {
                // The copy must not get ahead of the stored state. If that is
                // still the prior one, edits announced for it stay known.
                if (is_array($stored = self::currentRecord()) && $stored) {
                    self::write(self::COPY, ($stored === $prior ? $announced : []) + $stored, $stored);
                }
                return false;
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
            unset($next['blockReceipt'], $next['switching'], $next['selected']);
            if (get_option(Client::BLOCK_OWNER, null) === $identity) $next['blocks'] ??= [];
            $next['cursor'] = $id;
            $next = self::markReplay($next);
            if (($fence = self::fences()) !== null) $next['fence'] = $fence;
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
        $edition = $block['edition'] ?? null;
        if ($edition !== null && (!$chain || !is_string($edition) || !preg_match('/^[a-f0-9]{64}$/D', $edition))) return false;
        $paths = [$path];
        foreach ($edition !== null ? (array) ($block['otherPaths'] ?? []) : [] as $other) {
            // Hints only: the page of the edition is always purged.
            if (count($paths) <= 100 && is_string($other) && strlen($other) <= 2048
                && preg_match('~^/en/(?:[a-zA-Z0-9_-]+/)*[a-zA-Z0-9_-]*$~D', $other)) $paths[] = $other;
        }
        $existing = self::values($next);
        if (!empty($next['blocks']) && !$existing) return false;
        // Keep the old cursor until the exact page has been invalidated. An
        // interruption between the two commits replays the full page safely.
        $next['blocks'] = $changes + $existing;
        $next['blockEpoch'] = self::epoch();
        $next['blockGeneration'] = self::englishGeneration();
        $next['service'] = self::service();
        $next['site'] = TranslationEditions::site();
        unset($next['resumeGeneration']);
        unset($next['blockReceipt'], $next['switching'], $next['selected']);
        $digests = array_map('strval', array_keys($changes));
        $next = self::markReplay(['cursor' => $id] + $next);
        $finished = $next;
        $next['cursor'] = $cursor;
        $finished['blockReceipt'] = $block['receipt'];
        return self::publish($prior, $next, $finished, $options, ['en' => array_values(array_unique($paths))], $digests,
            $edition === null
                ? static fn() => TranslationEditions::edit(array_map(static fn($value) => [(int) $id, $value], $changes), (int) $id)
                : static fn(array $record) => TranslationEditions::select($edition, $path, (int) $id, $digests, $record));
    }

    /** Until a replay has caught up, readers use the copies of the selected editions. */
    public static function markReplay(array $record): array
    {
        unset($record['replay']);
        if (TranslationEditions::position() > (int) $record['cursor']) $record['replay'] = true;
        return $record;
    }
}
