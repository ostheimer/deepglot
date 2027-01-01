<?php

namespace Deepglot\Support;

use Deepglot\Api\Client;
use Deepglot\Config\Options;

defined('ABSPATH') || exit;

/**
 * Durable copies of complete, checked versions of a page ("editions").
 *
 * The service delivers an edition before anybody can see it. Each copy has its
 * own option, is never changed and never becomes visible by itself: only the
 * regular event of the feed selects it. While the selection of the feed is
 * lost, damaged or still catching up, the page is served from the copy of the
 * edition that was selected last. No request to the service is needed for that.
 */
final class TranslationEditions
{
    private const COPY = 'deepglot_edition_';
    private const INDEX = 'deepglot_editions';
    /** Path => selected edition, its last event and the later single edits. */
    private const ACTIVE = 'deepglot_active_editions';
    private const LIMIT = 24;
    private const MAX_BYTES = 1024 * 1024;
    private const ID = '/^[a-f0-9]{64}$/D';

    /**
     * A copied database must not show or confirm the editions of another site.
     * WordPress answers with the scheme of the current request, which differs
     * between a page view and a cron job on the command line. The API key may
     * change: the language generation already belongs to exactly one project.
     */
    public static function site(): string
    {
        return hash('sha256', (string) preg_replace('~^https?://~i', '', get_site_url()));
    }

    private static function remove(string $id): void
    {
        TranslationCache::forget(self::COPY . $id);
        delete_option(self::COPY . $id);
    }

    /** One pair per occurrence in page order, exactly as the service computes it. Nothing is normalized. */
    public static function checksum(array $occurrences): string
    {
        return hash('sha256', (string) json_encode(array_map(
            static fn($pair) => [$pair[0], hash('sha256', $pair[1])], array_values($occurrences)
        ), JSON_UNESCAPED_SLASHES));
    }

    /** Validated content of one stored copy, always read from the database. */
    private static function copy(string $id): ?array
    {
        $json = TranslationBlocks::stored(self::COPY . $id);
        $copy = is_string($json) ? json_decode($json, true) : null;
        if (!is_array($copy) || ($copy['id'] ?? null) !== $id || ($copy['site'] ?? null) !== self::site()
            || !is_array($copy['order'] ?? null) || !is_array($copy['texts'] ?? null)) return null;
        $keys = array_keys($copy['texts']);
        $occurrences = [];
        foreach ($copy['order'] as $index) {
            if (!is_int($index) || !isset($keys[$index]) || !is_string($copy['texts'][$keys[$index]])) return null;
            $occurrences[] = [$keys[$index], $copy['texts'][$keys[$index]]];
        }
        return self::checksum($occurrences) === ($copy['checksum'] ?? null) ? $copy : null;
    }

    private static function index(): array
    {
        $index = TranslationBlocks::stored(self::INDEX);
        return is_array($index) ? array_values(array_filter($index, static fn($id) => is_string($id) && preg_match(self::ID, $id))) : [];
    }

    /** What this installation can prove right now. Computed again for every poll, never remembered. */
    public static function receipts(string $instance): string
    {
        $receipts = [];
        // The service names at most this many open editions. They come first.
        foreach (self::index() as $id) {
            if (count($receipts) === self::LIMIT) break;
            $copy = self::copy($id);
            if (!$copy || $copy['install'] !== $instance || $copy['generation'] !== TranslationBlocks::englishGeneration()) continue;
            $receipts[] = $id . ':' . count($copy['order']) . ':' . $copy['checksum'];
        }
        return implode(',', $receipts);
    }

    /** Store the offered copy. True if there is something new to confirm with the next poll. */
    public static function accept($offer): bool
    {
        if (!is_array($offer) || !is_array($offer['open'] ?? null) || count($offer['open']) > self::LIMIT) return false;
        $open = array_filter($offer['open'], static fn($id) => is_string($id) && preg_match(self::ID, $id));
        $index = self::index();
        // Forget what the service has withdrawn. The visible edition stays
        // until the event of its successor has been applied here.
        $visible = [];
        foreach (self::rows() as $entry) array_push($visible, $entry['id'], $entry['before']['id'] ?? $entry['id']);
        foreach (array_diff($index, $open, $visible) as $id) self::remove($id);
        $kept = array_intersect($index, array_merge($open, $visible));
        $copy = is_array($offer['copy'] ?? null) ? $offer['copy'] : null;
        // A copy that is already confirmed is never written again.
        $known = is_string($copy['id'] ?? null)
            && strpos(self::receipts(TranslationChain::instance()), $copy['id'] . ':') !== false;
        $stored = $copy && !$known ? self::store($copy, $open) : null;
        if ($stored !== null) $kept[] = $stored;
        // Editions that are only kept for display must not displace open ones.
        $kept = array_values(array_unique(array_merge(array_intersect($open, $kept), $kept)));
        return ($kept === $index || TranslationBlocks::write(self::INDEX, $kept)) && $stored !== null;
    }

    private static function store(array $offer, array $open): ?string
    {
        $id = $offer['id'] ?? null;
        $generation = TranslationBlocks::englishGeneration();
        $instance = TranslationChain::instance();
        if (($offer['version'] ?? null) !== 1 || !in_array($id, $open, true) || $instance === ''
            || !$generation || ($offer['generation'] ?? null) !== $generation
            || !is_array($offer['members'] ?? null) || !$offer['members'] || count($offer['members']) > 128
            || !is_array($offer['order'] ?? null) || count($offer['order']) > 256
            || ($offer['count'] ?? null) !== count($offer['order'])) return null;
        $texts = [];
        foreach ($offer['members'] as $member) {
            $key = $member['cacheKey'] ?? null;
            $text = $member['text'] ?? null;
            if (!is_string($key) || !preg_match('/^[a-f0-9]{40}$/D', $key) || isset($texts[$key])
                || !is_string($text) || strlen($text) > 40000 || !preg_match('/[^\p{Z}\s]/u', $text)
                || preg_match('/__DEEPGLOT_GLOSSARY_|__DGSEG_/i', $text)) return null;
            $texts[$key] = $text;
        }
        if (count(array_unique($offer['order'])) !== count($texts)) return null;
        // ASCII only, so that a database with three-byte UTF-8 keeps every character.
        $json = json_encode([
            'id' => $id, 'site' => self::site(), 'install' => $instance, 'generation' => $generation,
            'checksum' => $offer['checksum'] ?? null, 'order' => array_values($offer['order']), 'texts' => $texts,
        ]);
        if (!is_string($json) || strlen($json) > self::MAX_BYTES) return null;
        if (TranslationBlocks::write(self::COPY . $id, $json) && self::copy($id)) return $id;
        self::remove($id);
        return null;
    }

    /** @return array<string, array> Stored selections of this site, also one that is not visible yet. */
    private static function rows(): array
    {
        $rows = TranslationBlocks::stored(self::ACTIVE);
        if (!is_array($rows) || !$rows) return [];
        $site = self::site();
        return array_filter($rows, static fn($entry) => is_array($entry) && ($entry['site'] ?? null) === $site);
    }

    /**
     * Selected editions, also while English is paused. A selection is stored
     * right before it becomes visible, together with the one it replaces
     * ("before"). It counts as soon as the feed position names its event. If
     * that position is lost, its copy decides: it names the event right before
     * the position does. Only if the copy is lost as well, the selection counts
     * by itself: the page may have been seen. A position that is still marked
     * as switching says that it was not, also without an identity (first
     * event) or after a new key. Later edits are decided in the same way.
     * Their batch is named separately ("pending"), and without any group only
     * the cursor of the position names it.
     *
     * @return array<string, array>
     */
    private static function entries($record): array
    {
        $entries = [];
        foreach (self::rows() as $path => $entry) {
            $pending = $entry['pending'] ?? null;
            // An older plugin version settles an edit without removing its batch.
            unset($entry['pending']);
            if (array_key_exists('before', $entry)) {
                $before = $entry['before'];
                unset($entry['before']);
                // This request may have found no position before the switch began.
                if (!isset($record['switching']) && !self::readable($record)) {
                    $record = TranslationBlocks::committed();
                    // Found now: it may be newer than the selections read before.
                    if (isset($record['switching']) || self::readable($record)) return self::entries($record);
                }
                if (($record['selected'] ?? null) !== ($pending ?? $entry['event'])
                    && ($pending === null || (int) ($record['cursor'] ?? 0) !== $pending)
                    && (isset($record['switching']) || self::readable($record))) $entry = $before;
            }
            if (is_array($entry)) $entries[$path] = $entry;
        }
        return $entries;
    }

    /** Drop the undecided part of an interrupted or finished switch. Only for the owner of the writer lock. */
    public static function settle(array $record): bool
    {
        foreach (self::rows() as $entry) {
            if (!array_key_exists('before', $entry)) continue;
            // If the position is lost since it was read, pages may show the new selection by now.
            return TranslationBlocks::write(self::ACTIVE, self::entries($record), $record);
        }
        return true;
    }

    /** A copy of the service at another address counts its events differently. Older plugin versions named no service. */
    private static function ofService(array $entry): bool
    {
        return !isset($entry['service']) || $entry['service'] === TranslationBlocks::service();
    }

    /**
     * Name the service of selections an older plugin version stored. They
     * belong to the one of the position. Only for the owner of the writer lock.
     */
    public static function nameService(array $record): void
    {
        $service = $record['service'] ?? (self::readable($record) ? TranslationBlocks::service() : null);
        $rows = $next = self::rows();
        foreach ($next as $path => $entry) {
            // An undecided switch is settled first.
            if ($service !== null && !array_key_exists('before', $entry)) $next[$path] += ['service' => $service];
        }
        if ($next !== $rows) TranslationBlocks::write(self::ACTIVE, $next, $record);
    }

    /** @return array<string, array> Those of the current service and language generation. */
    private static function active($record): array
    {
        $entries = self::entries($record);
        $generation = $entries ? TranslationBlocks::englishGeneration() : null;
        return $generation ? array_filter($entries, static fn($entry) => ($entry['generation'] ?? null) === $generation && self::ofService($entry)) : [];
    }

    /**
     * Store the edition an event is about to make visible. It has no effect
     * before the commit that names the event. A replayed older event changes nothing.
     */
    public static function select(string $id, string $path, int $event, array $digests, array $record): bool
    {
        $active = self::active($record);
        if (($active[$path]['event'] ?? 0) >= $event) return true;
        // The copy also holds the texts of the page that did not change.
        $copy = self::copy($id);
        $keys = array_unique(array_map('strval', array_merge($digests, array_keys($copy['texts'] ?? []))));
        $active[$path] = ['id' => $id, 'event' => $event, 'last' => $event, 'site' => self::site(), 'service' => TranslationBlocks::service(),
            'generation' => TranslationBlocks::englishGeneration(), 'keys' => implode('', $keys), 'edits' => [],
            'before' => $active[$path] ?? null];
        return TranslationBlocks::write(self::ACTIVE, $active);
    }

    /**
     * A copy never changes, so a later single edit is kept beside it. Like a
     * selection it has no effect before the commit that names its batch.
     *
     * @param array<string, array{int, string|bool}> $edits Digest => event and
     *        value: Base64 text, true for the source, false if it is only known to be outdated.
     * @param int $pending Last event of the batch.
     */
    public static function edit(array $edits, int $pending): bool
    {
        $entries = $next = self::entries(TranslationBlocks::record());
        $generation = $next ? TranslationBlocks::englishGeneration() : null;
        foreach ($next as $path => $entry) {
            // Events of another project or service say nothing about this selection.
            if (!self::ofService($entry) || ($generation !== null && ($entry['generation'] ?? null) !== $generation)) continue;
            foreach ($edits as $digest => [$event, $value]) {
                [$last, $known] = $entry['edits'][$digest] ?? [0, false];
                // A replayed event may come without its value. Keep the known one.
                if ($event <= $entry['event'] || $event < $last || ($event === $last && $known !== false)
                    || !self::contains($entry, (string) $digest)) continue;
                $next[$path]['edits'][$digest] = [$event, $value];
                $next[$path]['last'] = max($next[$path]['last'], $event);
            }
            if ($next[$path] !== $entry) $next[$path] += ['before' => $entry, 'pending' => $pending];
        }
        return $next === $entries || TranslationBlocks::write(self::ACTIVE, $next);
    }

    /** Whether a selected edition shows this text, even if only its single value is left. */
    public static function holds(string $digest): bool
    {
        foreach (self::active(TranslationBlocks::record()) as $entry) if (self::contains($entry, $digest)) return true;
        return false;
    }

    private static function contains(array $entry, string $digest): bool
    {
        $at = strpos($entry['keys'], $digest);
        while ($at !== false && $at % 40) $at = strpos($entry['keys'], $digest, $at + 1);
        return $at !== false;
    }

    /** Last event known for the selected editions, also if the position in the feed was lost. */
    public static function position(): int
    {
        return (int) max(array_merge([0], array_column(self::active(TranslationBlocks::record()), 'last')));
    }

    /** The feed position exists and belongs to the configured project. */
    private static function readable($record): bool
    {
        $settings = get_option(Options::OPTION_KEY, []);
        $identity = Client::configurationIdentityFor(
            (string) ($settings['api_key'] ?? ''), (string) ($settings['api_base_url'] ?? Options::defaults()['api_base_url'])
        );
        return is_array($record) && $identity !== '' && ($record['identity'] ?? null) === $identity;
    }

    /**
     * Event up to which the regular storage can be trusted, null for all.
     * It is 0 if the selection was lost and the feed starts again.
     */
    public static function trusted($record): ?int
    {
        // The copy of a position may name groups that cannot be read anymore.
        $lost = isset($record['copied']) && !empty($record['blocks']) && !TranslationBlocks::values($record);
        if (!$lost && self::readable($record)) {
            // A switch that was becoming visible already holds the texts of its event.
            $known = max((int) $record['cursor'], (int) ($record['selected'] ?? 0));
            $behind = !empty($record['replay'])
                || (isset($record['copied']) && max(array_merge([0], array_column(self::active($record), 'last'))) > $known);
            return $behind ? $known : null;
        }
        // A selection proves a switch as well, if the owner is lost with the position.
        return get_option(Client::BLOCK_OWNER, null) === null && !self::rows() ? null : 0;
    }

    /**
     * What a page must show instead of its regular storage, if that is
     * incomplete or behind. For each text the latest known event decides,
     * whichever edition or single edit it belongs to. An edition with a
     * missing text is used for all its texts, so that no page is mixed.
     *
     * @param array<string, string> $texts   Digest => source text of the page.
     * @param array<string, mixed>  $missing Digests without a value.
     * @param int|null $trusted See trusted().
     * @param mixed    $record  Feed position this page is rendered with.
     * @return array<string, string|null> Digest => value, null if the stored value is outdated.
     */
    public static function values(array $texts, array $missing, ?int $trusted, $record): array
    {
        $latest = $pages = $values = $copies = [];
        if (TranslationBlocks::englishGeneration() === null) {
            // After a new key nothing proves yet that an edition belongs to this
            // project. It is not shown, but neither is a text it has replaced. A
            // known position names the switch, so that no such text is read.
            foreach ($trusted === null || isset($record['fence']) ? [] : self::entries($record) as $entry) {
                foreach ($texts as $digest => $_) {
                    if ($entry['last'] > $trusted && self::contains($entry, (string) $digest)) $values[$digest] = null;
                }
            }
            return $values;
        }
        $active = self::active($record);
        foreach ($active as $path => $entry) {
            foreach ($texts as $digest => $_) {
                if (!self::contains($entry, (string) $digest)) continue;
                $pages[$path][$digest] = true;
                [$event, $value] = $entry['edits'][$digest] ?? [$entry['event'], null];
                if ($event > ($latest[$digest][0] ?? 0)) $latest[$digest] = [$event, $value, $path];
            }
        }
        $wanted = [];
        foreach ($latest as $digest => [$event, $value, $path]) {
            if (isset($missing[$digest]) && $value !== false) $wanted += $pages[$path];
            if ($trusted !== null && $event > $trusted) $wanted[$digest] = true;
        }
        foreach ($wanted as $digest => $_) {
            [$event, $value, $path] = $latest[$digest];
            if ($value === false) {
                if ($trusted !== null && $event > $trusted) $values[$digest] = null;
            } elseif ($value === true) {
                $values[$digest] = $texts[$digest];
            } elseif ($value !== null) {
                $values[$digest] = (string) base64_decode($value, true);
            } else {
                $copies[$path] ??= self::copy($active[$path]['id']) ?? [];
                if (isset($copies[$path]['texts'][$digest])) $values[$digest] = $copies[$path]['texts'][$digest];
                // Without its copy the text is unknown, but the replayed one is outdated.
                elseif ($trusted !== null && $event > $trusted) $values[$digest] = null;
            }
        }
        return $values;
    }
}
