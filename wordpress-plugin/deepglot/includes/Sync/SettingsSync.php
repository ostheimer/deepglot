<?php

namespace Deepglot\Sync;

use Deepglot\Api\Client;
use Deepglot\Config\Options;
use Deepglot\Support\TranslationWarmer;
use Deepglot\Support\TranslationCache;
use Deepglot\Support\TranslationBlocks;
use Deepglot\Support\TranslationChain;
use Deepglot\Support\TranslationEditions;
use Deepglot\Support\TranslationPageCache;

class SettingsSync
{
    private const RUNTIME_REFRESH_LOCK_OPTION = 'deepglot_runtime_refresh_lock';
    private const RUNTIME_REFRESH_BACKOFF_TRANSIENT = 'deepglot_runtime_refresh_backoff';
    private const RUNTIME_REFRESH_LOCK_TTL = 60;
    private const RUNTIME_REFRESH_FAILURE_BACKOFF = 60;
    private const CACHE_INVALIDATION_CURSOR_OPTION = 'deepglot_url_cache_invalidation_cursor';
    private const CACHE_INVALIDATION_DRAIN_HOOK = 'deepglot_drain_cache_invalidations';
    private const LANGUAGE_EPOCHS_OPTION = 'deepglot_language_cache_epochs';
    /** Page caches were not purged yet since the change with this token. */
    private const PURGE_PENDING_OPTION = 'deepglot_page_purge_pending';
    private const MAX_BACKGROUND_INVALIDATION_PAGES = 2;

    /** In-process fallback for isolated callers without WordPress option storage. */
    private static ?string $runtimeRefreshProcessLock = null;

    private Options $options;
    private Client $client;
    private ?TranslationWarmer $warmer;

    public function __construct(
        Options $options,
        Client $client,
        ?TranslationWarmer $warmer = null
    )
    {
        $this->options = $options;
        $this->client = $client;
        $this->warmer = $warmer;
    }

    public function register(): void
    {
        add_action('update_option_' . Options::OPTION_KEY, [$this, 'handleOptionUpdate'], 10, 2);
        add_action(self::CACHE_INVALIDATION_DRAIN_HOOK, [$this, 'drainCacheInvalidationsInBackground']);
    }

    public function handleOptionUpdate($oldValue, $newValue): void
    {
        if (!empty($GLOBALS['deepglot_applying_runtime_config'])) {
            return;
        }

        if (!is_array($newValue)) {
            return;
        }

        if ($this->runtimeSourceChanged($oldValue, $newValue)) {
            $previousMedia = get_option(Options::MEDIA_REPLACEMENTS_OPTION_KEY, []);
            $this->options->clearUrlSlugMappings();
            $this->options->clearMediaReplacements();
            if ($previousMedia !== get_option(Options::MEDIA_REPLACEMENTS_OPTION_KEY, [])) {
                $this->purgeMediaPageCaches();
            }
            // A new key or backend invalidates the cached 401 verdict. Without
            // this reset a corrected key would only take effect once the
            // circuit breaker's TTL expired (#245).
            delete_transient(Client::INVALID_API_KEY_TRANSIENT);
            $this->schedulePendingWarmQueueForIdentityChange($oldValue, $newValue);
        }

        $result = $this->sync($newValue);

        if (is_wp_error($result)) {
            // phpcs:ignore WordPress.PHP.DevelopmentFunctions.error_log_error_log -- Operational sync failures must reach the site error log without exposing credentials.
            error_log('[Deepglot] Settings sync failed: ' . $result->get_error_message());
        }
    }

    private function schedulePendingWarmQueueForIdentityChange($oldValue, array $newValue): void
    {
        if (
            !is_array($oldValue)
            || empty($newValue['enabled'])
            || trim((string) ($newValue['api_key'] ?? '')) === ''
            || trim((string) ($newValue['api_base_url'] ?? '')) === ''
            || empty($newValue['target_languages'])
            || !function_exists('wp_next_scheduled')
            || !function_exists('wp_schedule_single_event')
        ) {
            return;
        }

        $oldIdentity = Client::configurationIdentityFor(
            (string) ($oldValue['api_key'] ?? ''),
            (string) ($oldValue['api_base_url'] ?? '')
        );
        $newIdentity = Client::configurationIdentityFor(
            (string) ($newValue['api_key'] ?? ''),
            (string) ($newValue['api_base_url'] ?? '')
        );
        if (
            $oldIdentity === ''
            || $newIdentity === ''
            || hash_equals($oldIdentity, $newIdentity)
            || empty(get_option(TranslationWarmer::QUEUE_OPTION, []))
        ) {
            return;
        }

        $eventArgs = [$newIdentity];
        if (!wp_next_scheduled(TranslationWarmer::HOOK, $eventArgs)) {
            wp_schedule_single_event(time(), TranslationWarmer::HOOK, $eventArgs);
        }
    }

    public function sync(?array $settings = null, ?string $apiKeyOverride = null, ?string $baseUrlOverride = null)
    {
        $normalized = $settings !== null
            ? $this->options->sanitize($settings)
            : $this->options->all();

        if (empty($normalized['api_key']) && $apiKeyOverride === null) {
            return new \WP_Error('deepglot_sync_missing_key', __('No API key is configured for synchronization.', 'deepglot'));
        }

        if (empty($normalized['target_languages']) && !$this->options->hasRuntimeIdentity()) {
            return new \WP_Error('deepglot_sync_missing_languages', __('No target languages are configured for synchronization.', 'deepglot'));
        }

        $requestApiKey = $apiKeyOverride !== null
            ? trim($apiKeyOverride)
            : trim((string) ($normalized['api_key'] ?? ''));
        $requestBaseUrl = $baseUrlOverride !== null
            ? untrailingslashit($baseUrlOverride)
            : untrailingslashit((string) ($normalized['api_base_url'] ?? $this->options->getApiBaseUrl()));
        $usesStoredCredentials = $apiKeyOverride === null && $baseUrlOverride === null;

        if (empty($normalized['target_languages'])) {
            // The SaaS owns target activation. Its runtime readback can recover
            // a paused-all site; the settings-report endpoint requires targets.
            return $this->refreshRuntimeConfig($apiKeyOverride, $baseUrlOverride, true);
        }

        $settingsResult = $this->client->syncSettings($normalized, $apiKeyOverride, $baseUrlOverride);

        if (is_wp_error($settingsResult)) {
            $this->maybeFlagInvalidStoredCredentials(
                $settingsResult,
                $usesStoredCredentials,
                $requestApiKey,
                $requestBaseUrl
            );
            return $settingsResult;
        }

        if ($usesStoredCredentials) {
            // A successful settings-sync proves that the stored credentials
            // are accepted. Clear their stale 401 immediately; a subsequent
            // runtime-config 401 below will arm the marker again.
            $this->client->clearInvalidApiKeyForConfiguration(
                $requestApiKey,
                $requestBaseUrl
            );
        }

        $runtimeResult = $this->refreshRuntimeConfig($apiKeyOverride, $baseUrlOverride, true);

        if (is_wp_error($runtimeResult)) {
            $this->maybeFlagInvalidStoredCredentials(
                $runtimeResult,
                $usesStoredCredentials,
                $requestApiKey,
                $requestBaseUrl
            );
        }

        return is_wp_error($runtimeResult) ? $runtimeResult : $settingsResult;
    }

    public function maybeRefreshRuntimeConfig(): void
    {
        if (
            !$this->options->shouldRefreshRuntimeConfig()
            || get_transient(self::RUNTIME_REFRESH_BACKOFF_TRANSIENT) !== false
        ) {
            return;
        }

        $lockToken = $this->createRuntimeRefreshLockToken();
        if (!$this->acquireRuntimeRefreshLock($lockToken)) {
            return;
        }

        try {
            // Another request may have completed a refresh or established a
            // failure backoff while this request was waiting for the lock.
            if (
                !$this->options->shouldRefreshRuntimeConfig()
                || get_transient(self::RUNTIME_REFRESH_BACKOFF_TRANSIENT) !== false
            ) {
                return;
            }

            $result = $this->refreshRuntimeConfigWhileLocked();

            if (is_wp_error($result)) {
                set_transient(
                    self::RUNTIME_REFRESH_BACKOFF_TRANSIENT,
                    time(),
                    self::RUNTIME_REFRESH_FAILURE_BACKOFF
                );
                // phpcs:ignore WordPress.PHP.DevelopmentFunctions.error_log_error_log -- Operational refresh failures must reach the site error log without exposing credentials.
                error_log('[Deepglot] Runtime config sync failed: ' . $result->get_error_message());
            }
        } finally {
            $this->releaseRuntimeRefreshLock($lockToken);
        }
    }

    public function refreshRuntimeConfig(?string $apiKeyOverride = null, ?string $baseUrlOverride = null, bool $force = false)
    {
        if (!$force && !$this->options->shouldRefreshRuntimeConfig()) {
            return ['ok' => true, 'skipped' => true];
        }

        $lockToken = $this->createRuntimeRefreshLockToken();
        if (!$this->acquireRuntimeRefreshLock($lockToken)) {
            return ['ok' => true, 'skipped' => true];
        }

        try {
            // A non-forced caller can lose the initial freshness race before
            // acquiring the shared lock. Recheck while owning it so a refresh
            // completed by the preceding owner is not immediately repeated.
            if (!$force && !$this->options->shouldRefreshRuntimeConfig()) {
                return ['ok' => true, 'skipped' => true];
            }

            return $this->refreshRuntimeConfigWhileLocked($apiKeyOverride, $baseUrlOverride);
        } finally {
            $this->releaseRuntimeRefreshLock($lockToken);
        }
    }

    /**
     * Fetch and apply one runtime snapshot while the caller owns the shared
     * refresh lock. Keeping acquisition outside this method lets scheduled and
     * forced refreshes share the lock without recursively acquiring it.
     */
    private function refreshRuntimeConfigWhileLocked(?string $apiKeyOverride = null, ?string $baseUrlOverride = null)
    {
        // Capture key and base URL the fetch will use (the Client falls back
        // to the currently cached option) so applyRuntimeConfig can discard
        // the payload if the stored configuration changed in the meantime —
        // or if this fetch probed a candidate backend that was never saved
        // (test-connection overrides).
        $fetchKey = $apiKeyOverride !== null
            ? trim($apiKeyOverride)
            : trim($this->options->getApiKey());
        $fetchBaseUrl = $baseUrlOverride !== null
            ? untrailingslashit((string) $baseUrlOverride)
            : untrailingslashit($this->options->getApiBaseUrl());

        $identity = Client::configurationIdentityFor($fetchKey, $fetchBaseUrl);
        $repaired = !class_exists(TranslationBlocks::class) || TranslationBlocks::repair();
        $cursorRecord = get_option(self::CACHE_INVALIDATION_CURSOR_OPTION, []);
        if (class_exists(TranslationBlocks::class) && TranslationBlocks::awaitsRepair($cursorRecord)) $repaired = false;
        $cacheAfter = Client::cacheCursorFor($cursorRecord, $identity);
        $runtimeConfig = $this->client->fetchRuntimeConfig($apiKeyOverride, $baseUrlOverride);

        if (is_wp_error($runtimeConfig)) {
            return $runtimeConfig;
        }

        $previousSourceLanguage = $this->warmer !== null
            ? $this->options->getSourceLanguage()
            : null;
        $previousTargetLanguages = $this->warmer !== null
            ? $this->options->getTargetLanguages()
            : [];
        $previousSettings = get_option(Options::OPTION_KEY, []);
        $previousSettings = is_array($previousSettings) ? $previousSettings : [];
        $previousMedia = get_option(Options::MEDIA_REPLACEMENTS_OPTION_KEY, []);
        // First retire the stored texts, then name the new language generation.
        // After an interruption in between the next run still sees the change
        // and repeats it. In the other order it would never notice, and texts of
        // another project would stay.
        $expectedSettings = $previousSettings;
        if ($identity === Client::configurationIdentityFor(
            (string) ($previousSettings['api_key'] ?? ''), (string) ($previousSettings['api_base_url'] ?? Options::defaults()['api_base_url'])
        )) $expectedSettings = $this->options->withRuntimeProject($previousSettings, $runtimeConfig);
        $invalidatedTargets = $this->retireLanguages($previousSettings, $expectedSettings);
        if ($invalidatedTargets === null) {
            return new \WP_Error('deepglot_epoch_not_stored', 'The database refused to store the language state.');
        }
        $applied = $this->options->applyRuntimeConfig($runtimeConfig, $fetchKey, $fetchBaseUrl);

        if ($applied) {
            $currentSettings = get_option(Options::OPTION_KEY, []);
            $currentSettings = is_array($currentSettings) ? $currentSettings : [];
            // Only what the announced change did not cover.
            $invalidatedTargets = array_unique(array_merge($invalidatedTargets, $this->retireLanguages($expectedSettings, $currentSettings) ?? []));
            $pending = class_exists(TranslationBlocks::class) ? TranslationBlocks::stored(self::PURGE_PENDING_OPTION) : null;
            $purge = is_string($pending);
            foreach (['source_language', 'target_languages', 'visible_target_languages', 'automatic_target_languages', 'target_language_generations', 'automatic_translation'] as $runtimeKey) {
                $purge = $purge || ($previousSettings[$runtimeKey] ?? null) !== ($currentSettings[$runtimeKey] ?? null);
            }
            if ($purge) {
                $this->purgeMediaPageCaches();
                if (is_string($pending)) $this->finishPurge($pending);
            }
        } elseif ($invalidatedTargets !== []
            && $identity === Client::configurationIdentityFor($this->options->getApiKey(), $this->options->getApiBaseUrl())) {
            // Every attempt retires the texts again. Visitors therefore wait
            // before the next one, unless the key or address has just changed.
            return new \WP_Error('deepglot_settings_not_stored', 'The database refused to store the runtime settings.');
        }

        if ($previousMedia !== get_option(Options::MEDIA_REPLACEMENTS_OPTION_KEY, [])) {
            $this->purgeMediaPageCaches();
        }

        if ($applied) {
            if ($apiKeyOverride === null && $baseUrlOverride === null && isset($runtimeConfig['editions'])
                && TranslationEditions::accept($runtimeConfig['editions'])) {
                $this->scheduleCacheInvalidationDrain($identity);
            }
            $batch = $runtimeConfig['cacheInvalidations'] ?? null;
            $probe = $apiKeyOverride === null && $baseUrlOverride === null ? ($runtimeConfig['chainProbe'] ?? null) : null;
            if (!$repaired) {
                // This answer starts at the beginning of the feed.
                $this->scheduleCacheInvalidationDrain($identity, 60);
            } elseif (isset($cursorRecord['blockGeneration']) && TranslationBlocks::adoptable($cursorRecord, $identity)) {
                // The answer belongs to another position. Without success the next run tries again.
                $this->scheduleCacheInvalidationDrain($identity, TranslationBlocks::adopt($cursorRecord, $identity) ? 1 : 60);
            } elseif (isset($cursorRecord['blockEpoch']) && TranslationBlocks::retired($cursorRecord)) {
                // A response in flight during a generation change must not
                // repopulate the retired overlay. Refetch at the same cursor.
                TranslationBlocks::retirePreviousGeneration($identity);
                $this->scheduleCacheInvalidationDrain($identity);
            } elseif (Client::cacheCursorFor($cursorRecord, $identity) !== $cacheAfter) {
                $this->scheduleCacheInvalidationDrain($identity);
            } elseif (!empty($batch['entries']) && function_exists('doing_action') && doing_action('plugins_loaded')) {
                // Rocket's helpers may not exist yet. Keep the old page and value
                // together until init, then reacquire the lock and reject stale work.
                add_action('init', function () use ($batch, $identity, $cacheAfter, $probe) {
                    if ($identity !== Client::configurationIdentityFor($this->options->getApiKey(), $this->options->getApiBaseUrl())) return;
                    $token = $this->createRuntimeRefreshLockToken();
                    if (!$this->acquireRuntimeRefreshLock($token)) {
                        $this->scheduleCacheInvalidationDrain($identity, 60);
                        return;
                    }
                    try {
                        $record = get_option(self::CACHE_INVALIDATION_CURSOR_OPTION, []);
                        $cursor = Client::cacheCursorFor($record, $identity);
                        if ($cursor === $cacheAfter) $this->applyAndSchedule($batch, $identity, $cacheAfter, $probe);
                        else $this->scheduleCacheInvalidationDrain($identity);
                    } finally {
                        $this->releaseRuntimeRefreshLock($token);
                    }
                }, 0, 0);
            } elseif (is_array($batch)) {
                $this->applyAndSchedule($batch, $identity, $cacheAfter, $probe);
            }
            delete_transient(self::RUNTIME_REFRESH_BACKOFF_TRANSIENT);

            if ($this->warmer !== null) {
                $currentSourceLanguage = $this->options->getSourceLanguage();
                $currentTargetLanguages = $this->options->getTargetLanguages();
                if (
                    $previousSourceLanguage !== $currentSourceLanguage
                    || array_diff($previousTargetLanguages, $currentTargetLanguages) !== []
                    || array_diff($currentTargetLanguages, $previousTargetLanguages) !== []
                    || $invalidatedTargets !== []
                ) {
                    $this->warmer->reconcileLanguageConfiguration(
                        $currentSourceLanguage,
                        $currentTargetLanguages,
                        $invalidatedTargets
                    );
                }
            }
        }

        return $runtimeConfig;
    }

    /**
     * Make all stored texts of removed languages and replaced language
     * generations unreadable.
     *
     * @return string[]|null The languages, null if this could not be stored.
     */
    private function retireLanguages(array $from, array $to): ?array
    {
        $targets = array_diff((array) ($from['target_languages'] ?? []), (array) ($to['target_languages'] ?? []));
        foreach ((array) ($to['target_languages'] ?? []) as $target) {
            $generation = $to['target_language_generations'][$target] ?? null;
            if ($generation !== null && ($from['target_language_generations'][$target] ?? null) !== $generation) $targets[] = $target;
        }
        $targets = array_values(array_unique($targets));
        if ($targets === []) return [];
        // Stored pages still hold these texts until the purge that follows. An
        // interruption right after this only causes one needless purge.
        if (class_exists(TranslationBlocks::class)
            && !TranslationBlocks::write(self::PURGE_PENDING_OPTION, $this->createRuntimeRefreshLockToken())) return null;
        // This request may have read them before it waited for the service.
        if (class_exists(TranslationCache::class)) TranslationCache::forget(self::LANGUAGE_EPOCHS_OPTION);
        $epochs = get_option(self::LANGUAGE_EPOCHS_OPTION, []);
        $epochs = is_array($epochs) ? $epochs : [];
        foreach ($targets as $target) $epochs[$target] = max(0, (int) ($epochs[$target] ?? 0)) + 1;
        update_option(self::LANGUAGE_EPOCHS_OPTION, $epochs, false);
        return get_option(self::LANGUAGE_EPOCHS_OPTION, []) === $epochs ? $targets : null;
    }

    /**
     * Forget the pending purge once it has run, which may be only at init. By
     * then another process may have announced a newer one, which stays.
     */
    private function finishPurge(string $token): void
    {
        $finish = fn(): bool => $this->compareAndDeleteOption(self::PURGE_PENDING_OPTION, $token);
        if (function_exists('doing_action') && doing_action('plugins_loaded')) add_action('init', $finish, 1, 0);
        else $finish();
    }

    private function applyAndSchedule(array $batch, string $identity, string $cursor, $probe = null): void
    {
        if (!$this->applyCacheInvalidations(['cacheInvalidations' => $batch, 'chainProbe' => $probe], $identity, $cursor)) {
            $this->scheduleCacheInvalidationDrain($identity, 60);
        } elseif (!empty($batch['hasMore']) || isset($batch['entries'][0]['block'])) {
            $this->scheduleCacheInvalidationDrain($identity);
        }
    }

    /** Keep follow-up SaaS requests off the visitor request that refreshed settings. */
    private function scheduleCacheInvalidationDrain(string $identity, int $delay = 1): void
    {
        if (!function_exists('wp_next_scheduled') || !function_exists('wp_schedule_single_event')) return;
        $args = [$identity];
        if (!wp_next_scheduled(self::CACHE_INVALIDATION_DRAIN_HOOK, $args)) {
            wp_schedule_single_event(time() + $delay, self::CACHE_INVALIDATION_DRAIN_HOOK, $args);
        }
    }

    /** WP-Cron processes at most two pages per invocation and reschedules remaining work. */
    public function drainCacheInvalidationsInBackground(string $identity): void
    {
        if (Client::configurationIdentityFor($this->options->getApiKey(), $this->options->getApiBaseUrl()) !== $identity) return;
        $lockToken = $this->createRuntimeRefreshLockToken();
        if (!$this->acquireRuntimeRefreshLock($lockToken)) {
            $this->scheduleCacheInvalidationDrain($identity, 60);
            return;
        }
        try {
            if (!TranslationBlocks::repair()) {
                // For example because a page was being stored. Never read the feed from the start instead.
                $this->scheduleCacheInvalidationDrain($identity, 60);
                return;
            }
            for ($page = 0; $page < self::MAX_BACKGROUND_INVALIDATION_PAGES; $page++) {
                if (Client::configurationIdentityFor($this->options->getApiKey(), $this->options->getApiBaseUrl()) !== $identity) return;
                $record = get_option(self::CACHE_INVALIDATION_CURSOR_OPTION, []);
                if (TranslationBlocks::awaitsRepair($record)) {
                    $this->scheduleCacheInvalidationDrain($identity, 60);
                    return;
                }
                if (TranslationBlocks::adoptable($record, $identity)) {
                    if (!TranslationBlocks::adopt($record, $identity)) {
                        $this->scheduleCacheInvalidationDrain($identity, 60);
                        return;
                    }
                    $record = get_option(self::CACHE_INVALIDATION_CURSOR_OPTION, []);
                }
                if (isset($record['blockEpoch']) && !TranslationBlocks::retirePreviousGeneration($identity)) {
                    $this->scheduleCacheInvalidationDrain($identity, 60);
                    return;
                }
                $cursor = Client::cacheCursorFor($record, $identity);
                if (preg_match('/^\d{1,20}$/D', $cursor) !== 1) return;
                $runtimeConfig = $this->client->fetchRuntimeConfig();
                if (Client::configurationIdentityFor($this->options->getApiKey(), $this->options->getApiBaseUrl()) !== $identity) return;
                // Confirm a new copy with the next poll of this run.
                $copied = is_array($runtimeConfig) && isset($runtimeConfig['editions'])
                    && TranslationEditions::accept($runtimeConfig['editions']);
                if (is_wp_error($runtimeConfig) || !is_array($runtimeConfig)
                    || !$this->applyCacheInvalidations($runtimeConfig, $identity, $cursor)) {
                    $this->scheduleCacheInvalidationDrain($identity, 60);
                    return;
                }
                if ($copied) continue;
                if (empty($runtimeConfig['cacheInvalidations']['hasMore'])
                    && !isset($runtimeConfig['cacheInvalidations']['entries'][0]['block'])) return;
                $advanced = get_option(self::CACHE_INVALIDATION_CURSOR_OPTION, []);
                if (!is_array($advanced) || ($advanced['identity'] ?? '') !== $identity
                    || (int) ($advanced['cursor'] ?? 0) <= (int) $cursor) return;
            }
            $this->scheduleCacheInvalidationDrain($identity);
        } finally {
            $this->releaseRuntimeRefreshLock($lockToken);
        }
    }

    /** Apply only explicit digest events after the matching runtime snapshot was accepted. */
    private function applyCacheInvalidations(array $runtimeConfig, string $identity, string $cursor): bool
    {
        $batch = $runtimeConfig['cacheInvalidations'] ?? null;
        if (!is_array($batch) || !is_array($batch['entries'] ?? null) || count($batch['entries']) > 250) {
            return false;
        }
        if (($batch['entries'] || isset($batch['skippedTo']))
            && !TranslationBlocks::withWriter(fn() => $this->applyLockedPage($batch, $identity, $cursor))) return false;
        if (!$batch['entries'] && !isset($batch['skippedTo'])) TranslationBlocks::endInterruptedSwitch();
        if (is_array($runtimeConfig['chainProbe'] ?? null) && empty($batch['blocked'])) {
            TranslationChain::arm($runtimeConfig['chainProbe'], $identity);
        }
        return true;
    }

    private function applyLockedPage(array $batch, string $identity, string $cursor): bool
    {
        if (isset($batch['skippedTo'])) return TranslationBlocks::apply($batch, $this->options, $identity, $cursor);
        foreach ($batch['entries'] as $entry) {
            if (is_array($entry) && array_key_exists('block', $entry)) {
                return TranslationBlocks::apply($batch, $this->options, $identity, $cursor);
            }
        }
        $nextCursor = $cursor;
        $replacements = [];
        $paths = [];
        foreach ($batch['entries'] as $entry) {
            if (!is_array($entry)) return false;
            $id = (string) ($entry['id'] ?? '');
            $digest = (string) ($entry['cacheKey'] ?? '');
            if (preg_match('/^\d{1,20}$/D', $id) !== 1 || preg_match('/^[a-f0-9]{40}$/D', $digest) !== 1 || (int) $id <= (int) $nextCursor) {
                return false;
            }
            if (isset($entry['targetLang']) && (!is_string($entry['targetLang'])
                || preg_match('/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/D', $entry['targetLang']) !== 1)) {
                return false;
            }
            $target = $entry['targetLang'] ?? null;
            unset($replacements[$digest]);
            if (array_key_exists('replacement', $entry)) {
                $data = $entry['replacement'];
                if (!$target || !is_array($data) || !is_string($data['value'] ?? null)
                    || !is_string($data['sourceLang'] ?? null) || !is_array($data['paths'] ?? null)
                    || count($data['paths']) > 100) return false;
                if ($data['sourceLang'] === $this->options->getSourceLanguage()
                    && in_array($target, $this->options->getTargetLanguages(), true)) {
                    // Never readable as a value. Refuse it before anything is visible.
                    if (preg_match('/\A[\p{Z}\s]*\z/u', $data['value']) === 1) return false;
                    $replacements[$digest] = $entry;
                    foreach ($data['paths'] as $path) {
                        if (is_string($path) && $path !== '') $paths[$target][] = $path;
                    }
                }
            }
            if ($target && is_string($entry['urlPath'] ?? null) && $entry['urlPath'] !== '') {
                $paths[$target][] = $entry['urlPath'];
            }
            $nextCursor = $id;
        }
        if ($batch['entries'] !== []) {
            $prior = get_option(self::CACHE_INVALIDATION_CURSOR_OPTION, []);
            if (!is_array($prior) || Client::cacheCursorFor($prior, $identity) !== $cursor) return false;
            $receipt = ['identity' => $identity, 'cursor' => $nextCursor];
            if (($prior['identity'] ?? '') === $identity && isset($prior['editEpoch'])) {
                $receipt['editEpoch'] = $prior['editEpoch'];
            } elseif ($replacements) {
                $receipt['editEpoch'] = $nextCursor;
            }
            if (get_option(Client::BLOCK_OWNER, null) === $identity) $receipt['blocks'] = [];
            if ($cursor !== '0' && isset($prior['resumeGeneration'])) {
                $receipt['resumeGeneration'] = $prior['resumeGeneration'];
            }
            if (($fence = TranslationBlocks::fences()) !== null) $receipt['fence'] = $fence;
            $edits = [];
            foreach ($batch['entries'] as $entry) {
                if (($entry['targetLang'] ?? 'en') !== 'en') continue;
                // Also while English is paused: its editions return unchanged.
                $data = $entry['replacement'] ?? [];
                $value = ($data['sourceLang'] ?? null) === 'de' ? $data['value'] : null;
                $edits[$entry['cacheKey']] = [(int) $entry['id'], is_string($value) ? base64_encode($value) : false];
            }
            $digests = array_column($batch['entries'], 'cacheKey');
            $select = static fn() => TranslationEditions::edit($edits, (int) $nextCursor);
            $store = static fn() => (new TranslationCache())->applyDigests($digests, $replacements, $receipt);
            if (($prior['identity'] ?? '') === $identity && !empty($prior['blocks'])) {
                // Later single edits become visible like a group, with one commit
                // of the position. A text of a group therefore stays in the
                // position with its new value, and a text of an edition returns
                // to it: otherwise its old single value would be read again as
                // soon as the page is complete. Keep the old cursor until purge
                // succeeds so a retry is harmless.
                $known = TranslationBlocks::values($prior);
                $receipt['blocks'] = array_diff_key($known, array_flip($digests));
                foreach ($edits as $digest => [, $value]) {
                    if ($value !== false && isset($replacements[$digest])
                        && (isset($known[$digest]) || TranslationEditions::holds((string) $digest))) $receipt['blocks'][$digest] = $value;
                }
                $receipt['blockEpoch'] = $prior['blockEpoch'];
                foreach (['blockGeneration', 'service', 'site'] as $name) if (isset($prior[$name])) $receipt[$name] = $prior[$name];
                $receipt = TranslationBlocks::markReplay($receipt);
                // All other texts change with their single value. Until that is done, Rocket stores no page.
                $visible = ['cursor' => $cursor, 'switching' => true] + $receipt;
                return TranslationBlocks::publish($prior, $visible, $receipt, $this->options, $paths, [], $select, $store);
            }
            // Without a group the text changes with its single value. If this
            // ends before the position names it, Rocket must not store a page
            // that a slow request has rendered with the old text.
            if ($paths && $prior) {
                $switching = ['switching' => true] + $prior;
                if (!TranslationBlocks::commit($prior, $switching)) return false;
                $prior = $switching;
            }
            if (!TranslationBlocks::announceEdits($prior, $digests) || !$select()) return false;
            $receipt = TranslationBlocks::markReplay($receipt);
            if (!$store()) return false;
            if ($paths && function_exists('get_site_url')
                && !(new TranslationPageCache($this->options))->purge($paths)) {
                // The new text is visible, so other pages may be stored again. The
                // count differs from every earlier position: a slow request that
                // has rendered the old text must still not store it.
                if (isset($prior['switching'])) {
                    $next = ['attempt' => ($prior['attempt'] ?? 0) + 1] + $prior;
                    unset($next['switching']);
                    TranslationBlocks::commit($prior, $next);
                }
                return false;
            }
            return TranslationBlocks::commit($prior, $receipt) && TranslationEditions::settle($receipt);
        }
        return true;
    }

    /** A mapping may occur on any page, so known full-page caches need a site-wide purge. */
    private function purgeMediaPageCaches(): void
    {
        if (function_exists('rocket_clean_domain')) {
            // Rocket loads the purge function before its helpers on plugins_loaded.
            // One named callback coalesces multiple purges from the same refresh.
            if (function_exists('doing_action') && doing_action('plugins_loaded')) {
                add_action('init', 'rocket_clean_domain', 0, 0);
            } else {
                rocket_clean_domain();
            }
        }
        if (function_exists('w3tc_flush_all')) {
            w3tc_flush_all();
        }
        if (function_exists('do_action')) {
            do_action('litespeed_purge_all');
        }
        if (function_exists('wp_cache_clear_cache')) {
            wp_cache_clear_cache();
        }
    }

    private function acquireRuntimeRefreshLock(string $lockToken): bool
    {
        if (!$this->hasPersistentRuntimeRefreshLockStorage()) {
            if (self::$runtimeRefreshProcessLock !== null) {
                return false;
            }

            self::$runtimeRefreshProcessLock = $lockToken;
            return true;
        }

        $currentLock = get_option(self::RUNTIME_REFRESH_LOCK_OPTION, false);

        if ($currentLock !== false) {
            $currentLock = (string) $currentLock;
            $lockTimestamp = $this->runtimeRefreshLockTimestamp($currentLock);
            if ($lockTimestamp > 0 && microtime(true) - $lockTimestamp < self::RUNTIME_REFRESH_LOCK_TTL) {
                return false;
            }

            if (!$this->compareAndDeleteRuntimeRefreshLock($currentLock)) {
                return false;
            }
        }

        return (bool) add_option(self::RUNTIME_REFRESH_LOCK_OPTION, $lockToken, '', false);
    }

    private function releaseRuntimeRefreshLock(string $lockToken): void
    {
        if (
            self::$runtimeRefreshProcessLock !== null
            && hash_equals(self::$runtimeRefreshProcessLock, $lockToken)
        ) {
            self::$runtimeRefreshProcessLock = null;
            return;
        }

        $this->compareAndDeleteRuntimeRefreshLock($lockToken);
    }

    private function hasPersistentRuntimeRefreshLockStorage(): bool
    {
        global $wpdb;

        return function_exists('get_option')
            && function_exists('add_option')
            && isset($wpdb)
            && is_object($wpdb)
            && isset($wpdb->options)
            && method_exists($wpdb, 'delete');
    }

    private function createRuntimeRefreshLockToken(): string
    {
        $suffix = function_exists('wp_generate_uuid4')
            ? wp_generate_uuid4()
            : uniqid('', true);

        return sprintf('%.6F:%s', microtime(true), $suffix);
    }

    private function runtimeRefreshLockTimestamp(string $lockToken): float
    {
        $separator = strpos($lockToken, ':');
        $timestamp = $separator === false
            ? $lockToken
            : substr($lockToken, 0, $separator);

        return is_numeric($timestamp) ? (float) $timestamp : 0.0;
    }

    /**
     * Delete only the exact token this request observed or acquired. A
     * read-then-delete sequence is unsafe because another request can replace
     * the option between those operations.
     */
    private function compareAndDeleteRuntimeRefreshLock(string $lockToken): bool
    {
        return $this->compareAndDeleteOption(self::RUNTIME_REFRESH_LOCK_OPTION, $lockToken);
    }

    private function compareAndDeleteOption(string $name, string $value): bool
    {
        global $wpdb;

        if (
            !isset($wpdb)
            || !is_object($wpdb)
            || !isset($wpdb->options)
            || !method_exists($wpdb, 'delete')
        ) {
            return false;
        }

        // phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery -- A conditional option delete is required for compare-and-delete lock ownership.
        $deleted = $wpdb->delete(
            $wpdb->options,
            [
                'option_name' => $name,
                'option_value' => $value,
            ],
            ['%s', '%s']
        );

        if ((int) $deleted !== 1) {
            return false;
        }

        if (function_exists('wp_cache_delete')) {
            wp_cache_delete($name, 'options');
            wp_cache_delete('alloptions', 'options');
        }

        return true;
    }

    private function runtimeSourceChanged($oldValue, array $newValue): bool
    {
        $oldValue = is_array($oldValue) ? $oldValue : [];

        $oldApiKey = trim((string) ($oldValue['api_key'] ?? ''));
        $newApiKey = trim((string) ($newValue['api_key'] ?? ''));
        $oldBaseUrl = untrailingslashit((string) ($oldValue['api_base_url'] ?? ''));
        $newBaseUrl = untrailingslashit((string) ($newValue['api_base_url'] ?? ''));

        return $oldApiKey !== $newApiKey || $oldBaseUrl !== $newBaseUrl;
    }

    private function maybeFlagInvalidStoredCredentials(
        \WP_Error $error,
        bool $usesStoredCredentials,
        string $apiKey,
        string $baseUrl
    ): void
    {
        if (!$usesStoredCredentials) {
            return;
        }

        $data = method_exists($error, 'get_error_data')
            ? $error->get_error_data()
            : null;
        $statusCode = is_array($data) ? (int) ($data['status'] ?? 0) : 0;

        if ($statusCode === 401) {
            $this->client->flagInvalidApiKeyForConfiguration($apiKey, $baseUrl);
        }
    }
}
