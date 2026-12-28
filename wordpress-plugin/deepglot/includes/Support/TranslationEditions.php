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

    private static function identity(): string
    {
        $settings = get_option(Options::OPTION_KEY, []);
        return Client::configurationIdentityFor(
            (string) ($settings['api_key'] ?? ''), (string) ($settings['api_base_url'] ?? Options::defaults()['api_base_url'])
        );
    }

    /** A copied database must not show or confirm the editions of another site. */
    private static function site(string $identity): string
    {
        return hash('sha256', $identity . '|' . get_site_url());
    }

    /** One pair per occurrence in page order, exactly as the service computes it. Nothing is normalized. */
    public static function checksum(array $occurrences): string
    {
        return hash('sha256', (string) json_encode(array_map(
            static fn($pair) => [$pair[0], hash('sha256', $pair[1])], array_values($occurrences)
        ), JSON_UNESCAPED_SLASHES));
    }

    /** Validated content of one stored copy, always read from the database. */
    private static function copy(string $id, string $identity): ?array
    {
        $json = TranslationBlocks::stored(self::COPY . $id);
        $copy = is_string($json) ? json_decode($json, true) : null;
        if (!is_array($copy) || ($copy['id'] ?? null) !== $id || ($copy['site'] ?? null) !== self::site($identity)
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
    public static function receipts(string $identity, string $instance): string
    {
        $receipts = [];
        foreach (array_slice(self::index(), 0, self::LIMIT) as $id) {
            $copy = self::copy($id, $identity);
            if (!$copy || $copy['install'] !== $instance || $copy['generation'] !== TranslationBlocks::englishGeneration()) continue;
            $receipts[] = $id . ':' . count($copy['order']) . ':' . $copy['checksum'];
        }
        return implode(',', $receipts);
    }

    /** Store the offered copy. True if there is something new to confirm with the next poll. */
    public static function accept($offer, string $identity): bool
    {
        if (!is_array($offer) || !is_array($offer['open'] ?? null) || count($offer['open']) > self::LIMIT) return false;
        $open = array_filter($offer['open'], static fn($id) => is_string($id) && preg_match(self::ID, $id));
        $index = self::index();
        $kept = $index;
        // Forget what the service has withdrawn. The visible edition stays
        // until the event of its successor has been applied here.
        $visible = array_column(self::active($identity), 'id');
        foreach (array_diff($index, $open, $visible) as $id) {
            delete_option(self::COPY . $id);
            $kept = array_values(array_diff($kept, [$id]));
        }
        $copy = is_array($offer['copy'] ?? null) ? $offer['copy'] : null;
        // A copy that is already confirmed is never written again.
        $known = is_string($copy['id'] ?? null)
            && strpos(self::receipts($identity, TranslationChain::instance()), $copy['id'] . ':') !== false;
        $stored = $copy && !$known ? self::store($copy, $open, $identity) : null;
        if ($stored !== null && !in_array($stored, $kept, true)) $kept[] = $stored;
        if ($kept !== $index) update_option(self::INDEX, $kept, false);
        return $stored !== null && in_array($stored, self::index(), true);
    }

    private static function store(array $offer, array $open, string $identity): ?string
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
            'id' => $id, 'site' => self::site($identity), 'install' => $instance, 'generation' => $generation,
            'checksum' => $offer['checksum'] ?? null, 'order' => array_values($offer['order']), 'texts' => $texts,
        ]);
        if (!is_string($json) || strlen($json) > self::MAX_BYTES) return null;
        update_option(self::COPY . $id, $json, false);
        if (TranslationBlocks::stored(self::COPY . $id) === $json && self::copy($id, $identity)) return $id;
        delete_option(self::COPY . $id);
        return null;
    }

    /** @return array<string, array> Selected editions of this site and language generation. */
    private static function active(string $identity): array
    {
        $active = TranslationBlocks::stored(self::ACTIVE);
        if (!is_array($active) || !$active) return [];
        $generation = TranslationBlocks::englishGeneration();
        if (!$generation) return [];
        $site = self::site($identity);
        return array_filter($active, static fn($entry) => is_array($entry)
            && ($entry['site'] ?? null) === $site && ($entry['generation'] ?? null) === $generation);
    }

    private static function save(array $active): bool
    {
        update_option(self::ACTIVE, $active, false);
        return TranslationBlocks::stored(self::ACTIVE) === $active;
    }

    /** Remember the edition an event has just made visible. A replayed older event changes nothing. */
    public static function select(string $id, string $path, int $event, array $digests, string $identity): bool
    {
        $active = self::active($identity);
        if (($active[$path]['event'] ?? 0) >= $event) return true;
        // The copy also holds the texts of the page that did not change.
        $copy = self::copy($id, $identity);
        $keys = array_unique(array_map('strval', array_merge($digests, array_keys($copy['texts'] ?? []))));
        $active[$path] = ['id' => $id, 'event' => $event, 'last' => $event, 'site' => self::site($identity),
            'generation' => TranslationBlocks::englishGeneration(), 'keys' => implode('', $keys), 'edits' => []];
        return self::save($active);
    }

    /**
     * A copy never changes, so a later single edit is kept beside it.
     *
     * @param array<string, array{int, string|bool}> $edits Digest => event and
     *        value: Base64 text, true for the source, false if it is only known to be outdated.
     */
    public static function edit(array $edits, string $identity): bool
    {
        $active = $next = self::active($identity);
        foreach ($next as $path => $entry) {
            foreach ($edits as $digest => [$event, $value]) {
                if ($event <= $entry['event'] || $event < ($entry['edits'][$digest][0] ?? 0)
                    || !self::contains($entry, (string) $digest)) continue;
                $next[$path]['edits'][$digest] = [$event, $value];
                $next[$path]['last'] = max($next[$path]['last'], $event);
            }
        }
        return $next === $active || self::save($next);
    }

    private static function contains(array $entry, string $digest): bool
    {
        $at = strpos($entry['keys'], $digest);
        while ($at !== false && $at % 40) $at = strpos($entry['keys'], $digest, $at + 1);
        return $at !== false;
    }

    /** The feed is replayed and has not reached the selected editions yet. */
    public static function ahead(int $event, string $identity): bool
    {
        foreach (self::active($identity) as $entry) if ($entry['last'] > $event) return true;
        return false;
    }

    /**
     * Values for a page whose regular storage is incomplete. An edition is
     * used as a whole or not at all, also for its texts that were found.
     *
     * @param array<string, string> $texts   Digest => source text of the page.
     * @param array<string, mixed>  $missing Digests without a value.
     * @param int|null $event Position of a replay in progress. It must not show older editions again.
     * @return array<string, string> Digest => value.
     */
    public static function values(array $texts, array $missing, ?int $event): array
    {
        $identity = self::identity();
        if ($identity === '') return [];
        $values = [];
        foreach (self::active($identity) as $entry) {
            $needed = $event !== null && $entry['last'] > $event;
            foreach ($needed ? [] : $missing as $digest => $_) {
                if (($entry['edits'][$digest][1] ?? null) !== false && self::contains($entry, (string) $digest)) {
                    $needed = true;
                    break;
                }
            }
            $copy = $needed ? self::copy($entry['id'], $identity) : null;
            if (!$copy) continue;
            foreach (array_intersect_key($copy['texts'], $texts) as $digest => $text) {
                $edit = $entry['edits'][$digest][1] ?? null;
                if ($edit === false) continue;
                $values[$digest] = $edit === true ? $texts[$digest] : ($edit === null ? $text : (string) base64_decode($edit, true));
            }
        }
        return $values;
    }
}
