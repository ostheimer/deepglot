<?php

namespace Deepglot\Support;

/**
 * Thin wrapper around WordPress transients for caching translated texts.
 * Cache key: sha1(sourceLang + targetLang + original text), prefixed with "dg_".
 * TTL: 30 days by default (translations change infrequently).
 */
class TranslationCache
{
    public const LANGUAGE_EPOCHS_OPTION = 'deepglot_language_cache_epochs';
    /** Prefix for pre-envelope plain-string values. */
    private const LEGACY_PREFIX = 'dg_';
    /** Prefix for versioned, ASCII-safe envelope values. */
    private const ENVELOPE_KEY_PREFIX = 'dgv1_';
    // Separate digest-addressed entries from ambiguous pre-0.12.18 keys.
    // The epoch itself is checked by the envelope checksum.
    private const EPOCH_SUFFIX = '_e';
    /** Longest lifetime of any single value, also of those from older plugin versions. */
    public const TTL    = 30 * DAY_IN_SECONDS;
    /**
     * ASCII-only transient payload marker. Keeping this distinct from ordinary
     * translations lets existing plain-string cache entries remain readable.
     */
    private const ENVELOPE_PREFIX = 'deepglot-cache:';
    private const ENVELOPE_VERSION = 'v1';

    /** Fences read with the last lookup, before a missing value was requested. */
    private ?array $fences = null;

    private const CURSOR_OPTION = 'deepglot_url_cache_invalidation_cursor';

    // 0.12.19 rewrites the cursor without editEpoch. After a downgrade,
    // a subsequent upgrade must never resurrect a superseded protected value.
    private function editSuffix(string $digest = ''): string
    {
        $record = $this->position();
        // An interrupted edit may have replaced only the regular value yet. All others stay protected.
        return isset($record['editEpoch']) && !in_array($digest, (array) ($record['announced'] ?? []), true) ? '_edit_' . $record['editEpoch'] : '';
    }

    /** Position of this request, or its copy while it is lost. */
    private function position()
    {
        if (!function_exists('get_option')) return [];
        return class_exists(TranslationBlocks::class) ? TranslationBlocks::record() : get_option(self::CURSOR_OPTION, []);
    }

    private const UPGRADE_OPTION = 'deepglot_epoch_upgrade_01218';

    /** Only languages already in a positive epoch can have old scoped values. */
    public static function beginEpochUpgrade(): void
    {
        $state = get_option(self::UPGRADE_OPTION, false);
        if ($state === false) {
            $epochs = (array) get_option(self::LANGUAGE_EPOCHS_OPTION, []);
            unset($epochs['__url_cache_cursor']);
            $epochs = array_filter($epochs, static fn($epoch) => is_numeric($epoch) && (int) $epoch > 0);
            // Keep the one-time snapshot separate from subsequent edits.
            add_option(self::UPGRADE_OPTION, $epochs ? [
                'until' => time() + self::TTL, 'epochs' => $epochs,
            ] : [], '', false);
        } elseif (isset($state['epochs']) && $state['until'] <= time()) {
            // Keep the new namespace for writes made during the upgrade.
            update_option(self::UPGRADE_OPTION, ['until' => 0], false);
            foreach (str_split('0123456789abcdef') as $bucket) {
                delete_option(self::UPGRADE_OPTION . '_' . $bucket);
            }
        }
    }

    /**
     * Returns the cached translation or null if not found.
     */
    private function blockValues(string $source, string $target, array $texts, bool $render = false): array
    {
        $this->fences = $this->currentFences();
        if ($source !== 'de' || $target !== 'en' || !function_exists('get_option')) return [];
        $record = $this->position();
        if ($render && defined('WP_ROCKET_CACHE_PATH') && is_array($record) && function_exists('add_filter')) {
            TranslationBlocks::guardRocket($record);
        }
        if (empty($record['blocks'])) return [];
        $keys = isset($record['blocks']['pages'])
            ? array_map(static fn($text) => sha1('de|en|' . $text), $texts) : null;
        return TranslationBlocks::values($record, $keys);
    }

    public static function forgetCursor(): void
    {
        self::forget(self::CURSOR_OPTION);
        self::forget(TranslationBlocks::COPY);
    }

    /** Read this option from the database next time. */
    public static function forget(string $name): void
    {
        if (!function_exists('wp_cache_delete')) return;
        wp_cache_delete($name, 'options');
        // The first group of a site creates the option while this request
        // still remembers that it does not exist.
        // Another request may have added it to a shared list since this one has read that.
        $absent = function_exists('wp_cache_get') ? wp_cache_get('notoptions', 'options', true) : null;
        if (is_array($absent) && isset($absent[$name])) {
            unset($absent[$name]);
            wp_cache_set('notoptions', $absent, 'options');
        }
    }

    private function currentFences(): array
    {
        return function_exists('get_option') && class_exists(TranslationBlocks::class) ? (TranslationBlocks::fences() ?? []) : [];
    }

    /** Null when the committed selection cannot be read: an unverifiable write must be retried, not guessed. */
    private function committedBlockValues(string $source, string $target, array $texts): ?array
    {
        if ($source !== 'de' || $target !== 'en' || !function_exists('get_option')
            || !class_exists(TranslationBlocks::class)) return [];
        $record = TranslationBlocks::committed();
        if (!is_array($record)) return null;
        // A stale object cache would otherwise miss the group on every request
        // while each write correctly defers to it. Let the next one reload it.
        // Not during this request, which must keep the state it started with.
        if ($record !== $this->position() && function_exists('add_action')) {
            add_action('shutdown', [self::class, 'forgetCursor']);
        }
        if (empty($record['blocks'])) return [];
        return TranslationBlocks::values($record, array_map(static fn($text) => sha1('de|en|' . $text), $texts));
    }

    public function get(string $text, string $sourceLang, string $targetLang): ?string
    {
        return $this->readValue($text, $sourceLang, $targetLang, $this->blockValues($sourceLang, $targetLang, [$text]));
    }

    private function readValue(string $text, string $sourceLang, string $targetLang, array $blocks): ?string
    {
        if ($blocks) {
            $saved = $blocks[sha1($sourceLang . '|' . $targetLang . '|' . $text)] ?? null;
            if ($saved === true) return $text;
            if (is_string($saved)) {
                $decoded = base64_decode($saved, true);
                if (is_string($decoded) && !$this->isBlank($decoded)) return $decoded;
            }
        }
        [$envelopeKey, $binding, $epoch, $upgrade] = $this->envelopeKeys($text, $sourceLang, $targetLang);
        // A provider response already in flight cannot overwrite an accepted
        // edit. Only a later event or a language generation change retires it.
        $digest = sha1($sourceLang . '|' . $targetLang . '|' . $text);
        $saved = $this->readEdit($digest, $targetLang, $this->editSuffix($digest));
        if ($saved !== null) return $saved;
        $value = get_transient($envelopeKey);

        if ($value !== false) {
            $decoded = is_string($value) ? $this->decodeEnvelope($value, $binding) : null;

            return is_string($decoded) && !$this->isBlank($decoded) ? $decoded : null;
        }

        // Values without a token predate the switch of this text.
        if ($this->fence(sha1($sourceLang . '|' . $targetLang . '|' . $text), $targetLang) !== '') return null;

        if ($epoch > 0 || $upgrade) {
            // Paused languages cannot warm on demand. Honor existing values
            // until their original expiry, without extending their lifetime.
            if (($upgrade['until'] ?? 0) <= time()
                || (int) ($upgrade['epochs'][strtolower($targetLang)] ?? 0) !== $epoch) return null;

            $original = $sourceLang . '|' . $targetLang . '|' . $text;
            $digest = sha1($original);
            $edited = get_option(self::UPGRADE_OPTION . '_' . $digest[0], []);
            if (!is_array($edited) || isset($edited[$digest])) return null;

            $oldKey = self::ENVELOPE_KEY_PREFIX . ($epoch > 0 ? sha1($original . '|' . $epoch) : $digest);
            $old = get_transient($oldKey);
            if ($old !== false || $epoch > 0) {
                $decoded = is_string($old) ? $this->decodeEnvelope($old, $oldKey) : null;
                return is_string($decoded) && !$this->isBlank($decoded) ? $decoded : null;
            }
        }

        // Only a missing versioned key may fall back to the legacy plain
        // string. A malformed versioned value must never downgrade to it.
        $legacyValue = get_transient($this->legacyKey($text, $sourceLang, $targetLang));

        return is_string($legacyValue) && !$this->isBlank($legacyValue) ? $legacyValue : null;
    }

    /**
     * Stores a translation in the cache.
     *
     * @return bool Whether the exact versioned value is durably readable.
     */
    public function set(string $text, string $sourceLang, string $targetLang, string $translated): bool
    {
        return $this->write($text, $sourceLang, $targetLang, $translated,
            $this->committedBlockValues($sourceLang, $targetLang, [$text]));
    }

    /** A request that began before a switch must not store the value it replaced. */
    private function write(string $text, string $sourceLang, string $targetLang, string $translated, ?array $blocks): bool
    {
        if ($blocks === null || $this->isBlank($translated)) {
            return false;
        }

        if (isset($blocks[sha1($sourceLang . '|' . $targetLang . '|' . $text)])) {
            return $this->readValue($text, $sourceLang, $targetLang, $blocks) === $translated;
        }
        [$key, $binding] = $this->envelopeKeys($text, $sourceLang, $targetLang);
        $digest = sha1($sourceLang . '|' . $targetLang . '|' . $text);
        $saved = $this->readEdit($digest, $targetLang, $this->editSuffix($digest));
        if ($saved !== null) return $saved === $translated;
        $envelope = $this->encodeEnvelope($translated, $binding);

        if (set_transient($key, $envelope, self::TTL)) {
            return true;
        }

        // WordPress returns false both on a failed write and when the value
        // was already identical. Treat only an exact readback as durable.
        return get_transient($key) === $envelope;
    }

    /**
     * Returns cached translations for a batch of texts.
     * Returns an associative array indexed by the original text.
     * Missing entries are simply absent from the result.
     *
     * @param  string[] $texts
     * @return array<string, string>
     */
    public function getMany(array $texts, string $sourceLang, string $targetLang): array
    {
        if ($sourceLang !== 'de' || $targetLang !== 'en' || !function_exists('get_option')
            || !class_exists(TranslationBlocks::class)) return $this->readMany($texts, $sourceLang, $targetLang);
        // Single values are read one after the other. If their texts become a
        // group meanwhile, the remaining ones are gone. Only then, and for a
        // page with new texts, look once for a later selection and read the
        // whole page again from it. A complete page costs no additional query.
        for ($attempt = 0; ; $attempt++) {
            $record = $this->position();
            $hits = $this->readMany($texts, $sourceLang, $targetLang);
            $missing = [];
            foreach ($texts as $text) if (!isset($hits[$text])) $missing[sha1('de|en|' . $text)] = true;
            // The copy of a lost position may already announce a switch that began
            // after the position was repaired. Then the repaired one decides.
            if ((!$missing && !isset($record['copied'])) || $attempt === 3) break;
            $current = TranslationBlocks::committed();
            if (!is_array($current) || $current === $record) break;
            self::forgetCursor();
        }
        $trusted = TranslationEditions::trusted($record);
        if ($missing || $trusted !== null) {
            $sources = [];
            foreach ($texts as $text) $sources[sha1('de|en|' . $text)] = (string) $text;
            foreach (TranslationEditions::values($sources, $missing, $trusted, $record) as $digest => $value) {
                if ($value === null) unset($hits[$sources[$digest]]);
                else $hits[$sources[$digest]] = $value;
            }
        }
        return $hits;
    }

    private function readMany(array $texts, string $sourceLang, string $targetLang): array
    {
        $hits = [];
        // Pin one version for the entire DOM, even with a shared object cache.
        $blocks = $this->blockValues($sourceLang, $targetLang, $texts, true);

        // Avoid one extra database round trip per segment for the edit guard.
        $suffix = $this->editSuffix();
        if ($suffix !== '' && function_exists('wp_prime_option_caches') && !wp_using_ext_object_cache()) {
            foreach (array_chunk($texts, 100) as $chunk) {
                $options = [];
                foreach ($chunk as $text) {
                    [$key] = $this->digestKeys(sha1($sourceLang . '|' . $targetLang . '|' . $text), $targetLang, false);
                    $options[] = '_transient_' . $key . $suffix;
                    $options[] = '_transient_timeout_' . $key . $suffix;
                }
                wp_prime_option_caches($options);
            }
        }

        foreach ($texts as $text) {
            $cached = $this->readValue($text, $sourceLang, $targetLang, $blocks);

            if ($cached !== null) {
                $hits[$text] = $cached;
            }
        }

        return $hits;
    }

    /**
     * Stores a batch of translations.
     *
     * @param array<string, string> $translations original => translated
     * @return array<string, bool> original => durable write result
     */
    public function setMany(array $translations, string $sourceLang, string $targetLang): array
    {
        $results = [];
        $blocks = $this->committedBlockValues($sourceLang, $targetLang, array_map('strval', array_keys($translations)));

        foreach ($translations as $original => $translated) {
            $results[$original] = $this->write((string) $original, $sourceLang, $targetLang, $translated, $blocks);
        }

        return $results;
    }

    /** Delete both current and legacy transients for one SaaS-provided digest. */
    public function deleteByDigest(string $digest): bool
    {
        return $this->deleteByDigests([$digest]);
    }

    /** Called under the runtime refresh lock, once per validated feed page. */
    public function deleteByDigests(array $digests): bool
    {
        return $this->applyDigests($digests, [], get_option(self::CURSOR_OPTION, []));
    }

    /** Without the protected values, texts show their regular one, as they do while the position is lost. */
    public function forgetEdits(array $digests, array $record): bool
    {
        if (!isset($record['editEpoch'])) return true;
        foreach ($digests as $digest) {
            foreach (['', self::EPOCH_SUFFIX] as $scope) {
                $key = self::ENVELOPE_KEY_PREFIX . $digest . $scope . '_edit_' . $record['editEpoch'];
                // After a refused deletion WordPress itself believes that the value is gone.
                if (get_transient($key) !== false && !delete_transient($key)) return false;
            }
        }
        return true;
    }

    /** Replace in place before retiring legacy fallbacks. Never delete a live replacement. */
    public function applyDigests(array $digests, array $replacements, array $receipt): bool
    {
        $suffix = isset($receipt['editEpoch']) ? '_edit_' . $receipt['editEpoch'] : '';
        if ($replacements && $suffix === '') return false;
        foreach ($digests as $digest) {
            if (!is_string($digest) || preg_match('/^[a-f0-9]{40}$/D', $digest) !== 1) return false;
        }
        // Old epoch keys cannot be reconstructed from a digest. Block old
        // reads durably before deletion, even if an object cache evicts the
        // new value. Split edits by the first hex digit to avoid loading or
        // rewriting the complete history for each read or small batch.
        $state = get_option(self::UPGRADE_OPTION, false);
        if ($state === false && function_exists('add_option')) {
            self::beginEpochUpgrade();
            $state = get_option(self::UPGRADE_OPTION, false);
            if ($state === false) return false;
        }
        $keep = [];
        foreach ($replacements as $digest => $entry) {
            $value = $entry['replacement']['value'];
            if ($this->isBlank($value)) return false;
            [$key, $binding] = $this->digestKeys($digest, $entry['targetLang']);
            $envelope = $this->encodeEnvelope($value, $binding);
            [$plain, $guardBinding] = $this->digestKeys($digest, $entry['targetLang'], false);
            $guard = $plain . $suffix;
            $edit = $this->editValue($digest, $value, $guardBinding);
            $active = $this->editSuffix() === $suffix;
            $base = get_transient($key);
            $protected = get_transient($guard);
            $before = [$key => $base, $guard => $protected];
            $writes = [];
            if ($active && $this->readEdit($digest, $entry['targetLang'], $suffix) === null) {
                // Pin the currently readable machine value while replacing
                // the base key. Never copy a different language generation.
                $readable = is_string($base) ? $this->decodeEnvelope($base, $binding) : null;
                if ($readable !== null) {
                    $writes[] = [$guard, $this->editValue($digest, $readable, $guardBinding)];
                } else {
                    $active = false;
                }
            }
            // Publish the readable slot last. If either write fails restore
            // both, including a formerly absent slot. Otherwise a later
            // eviction can reveal the unconfirmed edit through the fallback.
            $writes[] = $active ? [$key, $envelope] : [$guard, $edit];
            $writes[] = $active ? [$guard, $edit] : [$key, $envelope];
            foreach ($writes as [$slot, $payload]) {
                if (get_transient($slot) === $payload) continue;
                set_transient($slot, $payload, self::TTL);
                if (get_transient($slot) !== $payload) {
                    foreach ($before as $name => $old) {
                        if (get_transient($name) === $old) continue;
                        if ($old === false) delete_transient($name);
                        else set_transient($name, $old, self::TTL);
                    }
                    return false;
                }
            }
            $keep[$key] = $keep[$guard] = true;
        }
        if (($state['until'] ?? 0) > time()) {
            $buckets = [];
            foreach ($digests as $digest) $buckets[$digest[0]][$digest] = true;
            foreach ($buckets as $bucket => $edits) {
                $option = self::UPGRADE_OPTION . '_' . $bucket;
                $previous = get_option($option, []);
                if (!is_array($previous)) return false;
                $next = $previous + $edits;
                update_option($option, $next, false);
                if (get_option($option, false) !== $next) return false;
            }
        }
        foreach (array_unique($digests) as $digest) {
            $base = self::ENVELOPE_KEY_PREFIX . $digest;
            $keys = [$base . self::EPOCH_SUFFIX, self::LEGACY_PREFIX . $digest];
            if ($suffix !== '') {
                $keys[] = $base . $suffix;
                $keys[] = $base . self::EPOCH_SUFFIX . $suffix;
            }
            if (($fence = $this->fence($digest, 'en')) !== '') {
                foreach ([$base, $base . self::EPOCH_SUFFIX] as $name) $keys[] = $name . $fence;
            }
            // During migration the base key for literal "text|2" may be
            // the old translation of "text" at epoch 2. Only block its digest.
            if (($state['until'] ?? 0) <= time()) $keys[] = $base;
            foreach ($keys as $key) {
                if (isset($keep[$key]) || get_transient($key) === false) continue;
                delete_transient($key);
                if (get_transient($key) !== false) return false;
            }
        }
        return true;
    }

    /**
     * Invalidates all Deepglot transients.
     * Note: WordPress does not support wildcard deletion; we tag keys in options instead.
     */
    public function flush(): void
    {
        global $wpdb;

        // phpcs:ignore WordPress.DB.DirectDatabaseQuery
        $wpdb->query(
            $wpdb->prepare(
                "DELETE FROM {$wpdb->options} WHERE option_name LIKE %s OR option_name LIKE %s OR option_name LIKE %s OR option_name LIKE %s",
                '_transient_' . self::LEGACY_PREFIX . '%',
                '_transient_timeout_' . self::LEGACY_PREFIX . '%',
                '_transient_' . self::ENVELOPE_KEY_PREFIX . '%',
                '_transient_timeout_' . self::ENVELOPE_KEY_PREFIX . '%'
            )
        );
    }

    private function legacyKey(string $text, string $sourceLang, string $targetLang): string
    {
        return self::LEGACY_PREFIX . sha1($sourceLang . '|' . $targetLang . '|' . $text);
    }

    /**
     * A digest event must address the transient without knowing the source
     * text or epoch. Bind the generation to its value instead of hashing it
     * into the lookup key.
     *
     * @return array{string,string,int,array} Key, checksum binding, epoch, upgrade state.
     */
    private function envelopeKeys(string $text, string $sourceLang, string $targetLang): array
    {
        return $this->digestKeys(sha1($sourceLang . '|' . $targetLang . '|' . $text), $targetLang);
    }

    private function digestKeys(string $digest, string $targetLang, bool $fenced = true): array
    {
        $epoch = $this->languageEpoch($targetLang);
        $key = self::ENVELOPE_KEY_PREFIX . $digest;
        $upgrade = function_exists('get_option') ? (array) get_option(self::UPGRADE_OPTION, []) : [];
        $fence = $fenced ? $this->fence($digest, $targetLang) : '';
        if ($epoch === 0 && !$upgrade) return [$key . $fence, $key . $fence, 0, []];

        $key .= self::EPOCH_SUFFIX . $fence;
        return [$key, $key . '|' . $epoch, $epoch, $upgrade];
    }

    /**
     * A confirmed edit must stay readable when the token of its text is later
     * forgotten or merged. Its name therefore has no token. The value names it
     * instead, so that an edit from before the last known switch is not used.
     */
    private function editValue(string $digest, string $value, string $binding): string
    {
        $fence = $this->fence($digest, '');
        return ($fence === '' ? '' : $fence . '|') . $this->encodeEnvelope($value, $binding);
    }

    private function readEdit(string $digest, string $targetLang, string $suffix): ?string
    {
        if ($suffix === '') return null;
        [$key, $binding] = $this->digestKeys($digest, $targetLang, false);
        $stored = get_transient($key . $suffix);
        if (!is_string($stored)) return null;
        $end = strpos($stored, '|');
        $known = $this->fence($digest, '');
        if ($known !== '' && $known !== ($end === false ? '' : substr($stored, 0, $end))) return null;
        return $this->decodeEnvelope($end === false ? $stored : substr($stored, $end + 1), $binding);
    }

    /** Empty language: only the token of this very text, not the merged one. */
    private function fence(string $digest, string $targetLang): string
    {
        $this->fences ??= $this->currentFences();
        if (!$this->fences) return '';
        $token = TranslationBlocks::fenceToken($this->fences, $digest, strtolower($targetLang));
        return $token === '' ? '' : '_g' . $token;
    }

    private function languageEpoch(string $targetLang): int
    {
        if (!function_exists('get_option')) {
            return 0;
        }
        $epochs = get_option(self::LANGUAGE_EPOCHS_OPTION, []);
        return is_array($epochs) ? max(0, (int) ($epochs[strtolower($targetLang)] ?? 0)) : 0;
    }

    private function isBlank(string $value): bool
    {
        return $value === '' || preg_match('/\A[\p{Z}\s]*\z/u', $value) === 1;
    }

    /**
     * Encodes a translation for databases with legacy three-byte UTF-8
     * transient tables. The raw translation is never written directly.
     */
    private function encodeEnvelope(string $translated, string $key): string
    {
        $payload = $this->base64UrlEncode($translated);

        return self::ENVELOPE_PREFIX
            . self::ENVELOPE_VERSION
            . ':'
            . $payload
            . ':'
            . hash('sha256', $key . "\0" . $translated);
    }

    /**
     * Returns null for malformed, corrupted, or unsupported envelope values.
     * This deliberately never deserializes cache data.
     */
    private function decodeEnvelope(string $value, string $key): ?string
    {
        $parts = explode(':', $value);

        if (
            count($parts) !== 4
            || $parts[0] !== rtrim(self::ENVELOPE_PREFIX, ':')
            || $parts[1] !== self::ENVELOPE_VERSION
            || !preg_match('/^[A-Za-z0-9_-]*$/D', $parts[2])
            || !preg_match('/^[a-f0-9]{64}$/D', $parts[3])
        ) {
            return null;
        }

        $payload = $parts[2];
        $remainder = strlen($payload) % 4;

        if ($remainder === 1) {
            return null;
        }

        $decoded = base64_decode(
            strtr($payload, '-_', '+/') . str_repeat('=', (4 - $remainder) % 4),
            true
        );

        if (
            $decoded === false
            || !hash_equals($payload, $this->base64UrlEncode($decoded))
            || !hash_equals($parts[3], hash('sha256', $key . "\0" . $decoded))
        ) {
            return null;
        }

        return $decoded;
    }

    private function base64UrlEncode(string $value): string
    {
        return rtrim(strtr(base64_encode($value), '+/', '-_'), '=');
    }
}
