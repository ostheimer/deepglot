<?php
/** Issue #446: stored pages and direct requests show the same version before, during and after a switch. */

use Deepglot\Api\Client;
use Deepglot\Config\Options;
use Deepglot\Support\TranslationCache;
use Deepglot\Sync\SettingsSync;

require_once __DIR__ . '/../includes/Autoloader.php';
(new Deepglot\Autoloader(__DIR__ . '/../includes'))->register();

define('DAY_IN_SECONDS', 86400);
define('WP_ROCKET_CACHE_PATH', sys_get_temp_dir() . '/dg-stale-' . bin2hex(random_bytes(6)));
const CURSOR = 'deepglot_url_cache_invalidation_cursor';
function get_site_url() { return 'https://example.invalid'; }
function get_option($key, $default = false) { return $GLOBALS['opts'][$key] ?? $default; }
function update_option($key, $value, $autoload = false) { $GLOBALS['opts'][$key] = $value; return true; }
function get_transient($key) { return $GLOBALS['values'][$key] ?? false; }
function set_transient($key, $value, $ttl) {
    // WordPress runs "pre_set_transient_*" here, right before it stores the value.
    if ($callback = $GLOBALS['beforeStore'] ?? null) {
        $GLOBALS['beforeStore'] = null;
        $callback();
    }
    $GLOBALS['values'][$key] = $value;
    return true;
}
function delete_transient($key) {
    if (!empty($GLOBALS['failTransientDelete'])) return false;
    unset($GLOBALS['values'][$key]);
    return true;
}
function add_filter($hook, $callback, $priority) { if ($hook === 'do_rocket_generate_caching_files') $GLOBALS['guard'] = $callback; }
function add_action($hook, $callback) { if ($hook === 'shutdown') $GLOBALS['atEnd'][] = $callback; }
function apply_filters($hook, $value) { return $value; }
function do_action($hook, $url = null) {
    if ($hook === 'litespeed_purge_url' && $callback = $GLOBALS['atOtherPurge'] ?? null) $callback();
}
function untrailingslashit($value) { return rtrim($value, '/'); }
function maybe_unserialize($value) { return $value; }
function wp_delete_file_from_directory($file, $dir) {
    if ($callback = $GLOBALS['atPurge'] ?? null) $callback();
    return empty($GLOBALS['failDelete']) && dirname($file) === $dir && unlink($file);
}
function wp_cache_delete($key, $group) { $GLOBALS['reloaded'][] = $key; }
function wp_parse_args($value, $defaults) { return $value + $defaults; }
function checkOrder($ok, $message) { if (!$ok) throw new RuntimeException($message); }

$config = new class extends Options {
    public function getRoutingMode(): string { return 'SUBDIRECTORY'; }
    public function getDomainMappings(): array { return []; }
    public function getUrlSlugMappings(): array { return []; }
    public function getSourceLanguage(): string { return 'de'; }
    public function getTargetLanguages(): array { return ['en', 'fr']; }
    public function getApiKey(): string { return 'fixture'; }
    public function getApiBaseUrl(): string { return 'https://example.invalid'; }
};
$identity = Client::configurationIdentityFor($config->getApiKey(), $config->getApiBaseUrl());
$sync = new SettingsSync($config, new Client($config));
$apply = new ReflectionMethod($sync, 'applyCacheInvalidations');
if (PHP_VERSION_ID < 80100) $apply->setAccessible(true);

$source = ['Die Rose.', 'Die Tulpe.'];
$old = ['The tulip.', 'The rose.'];
$new = ['The rose.', 'The tulip.'];
$entry = static function (int $id, array $texts) use ($source): array {
    $members = [];
    foreach ($texts as $i => $value) $members[] = ['cacheKey' => sha1('de|en|' . $source[$i]), 'value' => $value];
    return ['id' => (string) $id, 'targetLang' => 'en', 'cacheKey' => sha1('group'), 'urlPath' => '/en/flowers/',
        'block' => ['version' => 1, 'sourceLang' => 'de', 'receipt' => hash('sha256', (string) $id),
            'count' => count($members), 'members' => $members]];
};
$run = static fn(array $entry, string $cursor): bool => $apply->invoke(
    $sync, ['cacheInvalidations' => ['entries' => [$entry]]], $identity, $cursor
);
$read = static fn(): array => array_values((new TranslationCache())->getMany($source, 'de', 'en'));
$root = WP_ROCKET_CACHE_PATH . '/example.invalid/en/flowers';
$files = ["$root/index-https.html", "$root/#lang=en/index-https.html"];
$store = static function () use ($files) {
    foreach ($files as $file) {
        if (!is_dir(dirname($file))) mkdir(dirname($file), 0700, true);
        file_put_contents($file, 'old page');
        touch($file, time() - 60);
    }
};

try {
    // The guard belongs to the first page of a request: let it start during a switch.
    $opts = [CURSOR => ['switching' => 'token']];
    $read();
    checkOrder(isset($guard) && $guard(true) === false, 'Rocket could store the old page during a switch');
    $opts = [Options::OPTION_KEY => ['api_key' => $config->getApiKey(), 'api_base_url' => $config->getApiBaseUrl()]];
    $values = [];
    // Both starting points: no group yet, and an earlier group.
    foreach ([false, true] as $grouped) {
        unset($opts[CURSOR], $opts[Client::BLOCK_OWNER], $opts['deepglot_switch_tokens']);
        $values = [];
        if ($grouped) checkOrder($run($entry(1, $old), '0'), 'Fixture group failed');
        else (new TranslationCache())->setMany(array_combine($source, $old), 'de', 'en');
        $cursor = $grouped ? '1' : '0';
        $before = $opts[CURSOR] ?? [];
        $store();

        // Interrupted at the first file: direct and stored pages both stay old.
        $states = [];
        $atPurge = static function () use (&$states, $read) { $states[] = $read(); };
        $failDelete = true;
        checkOrder(!$run($entry(2, $new), $cursor) && $states === [$old], 'A direct request saw the new version too early');
        checkOrder($read() === $old && ($opts[CURSOR] ?? []) === $before, 'A failed switch left another state');
        checkOrder(array_filter($files, 'is_file') === $files, 'Fixture files changed');

        // The process ends there: every request still shows the old version.
        $failDelete = false;
        $atPurge = static function () { throw new RuntimeException('process ended'); };
        try { $run($entry(2, $new), $cursor); } catch (RuntimeException $error) {
            checkOrder($error->getMessage() === 'process ended', $error->getMessage());
        }
        checkOrder(isset($opts[CURSOR]['switching']) && $read() === $old, 'An interrupted switch changed the text');

        // The retry removes every copy before the first new text is visible.
        $store();
        $states = [];
        $atPurge = static function () use (&$states, $read) { $states[] = $read(); };
        $others = [];
        $atOtherPurge = static function () use (&$others, $read) { $others[] = $read(); };
        checkOrder($run($entry(2, $new), $cursor), 'Retry failed');
        $atOtherPurge = null;
        // Other caches have no write guard, so they are purged once more afterwards.
        checkOrder($others && $others[0] === $old && end($others) === $new, 'Another cache could keep the old page');
        checkOrder($states === [$old, $old], 'A copy was removed after the switch');
        checkOrder($read() === $new && !array_filter($files, 'is_file') && !isset($opts[CURSOR]['switching'])
            && $opts[CURSOR]['blockReceipt'] === hash('sha256', '2'), 'Switch incomplete');
    }

    // The first group of an installation that has already read other events.
    $feed = static fn(array $batch): bool => $apply->invoke($sync, ['cacheInvalidations' => $batch], $identity, '5');
    $interrupt = static function () use (&$opts, &$values, &$atPurge, $source, $old, $store, $run, $entry, $identity) {
        unset($opts[Client::BLOCK_OWNER], $opts['deepglot_switch_tokens']);
        $opts[CURSOR] = ['identity' => $identity, 'cursor' => '5'];
        $values = [];
        (new TranslationCache())->setMany(array_combine($source, $old), 'de', 'en');
        $store();
        $atPurge = static function () { throw new RuntimeException('process ended'); };
        try { $run($entry(6, $old), '5'); } catch (RuntimeException $error) {}
        checkOrder(isset($opts[CURSOR]['switching']), 'Fixture was not interrupted');
        $atPurge = null;
    };
    $interrupt();
    checkOrder(Client::cacheCursorFor($opts[CURSOR], $identity) === '5', 'An interrupted first group replays the feed');
    $failDelete = true;
    checkOrder(!$run($entry(6, $new), '5') && Client::cacheCursorFor($opts[CURSOR], $identity) === '5'
        && $read() === $old, 'A failed first group replays the feed');
    $failDelete = false;
    checkOrder($run($entry(6, $new), '5') && $read() === $new && $opts[Client::BLOCK_OWNER] === $identity
        && Client::cacheCursorFor($opts[CURSOR], $identity) === '6', 'First group incomplete');

    // The service does not offer that page anymore: nothing may block Rocket for good.
    foreach ([['entries' => []], ['entries' => [], 'blocked' => true],
        ['entries' => [], 'skippedTo' => '6', 'hasMore' => true]] as $batch) {
        $interrupt();
        checkOrder($feed($batch) && !isset($opts[CURSOR]['switching']) && $read() === $old, 'Abandoned switch remains');
    }
    $interrupt();
    $opts[CURSOR]['blockEpoch'] = 0;
    $opts[TranslationCache::LANGUAGE_EPOCHS_OPTION] = ['en' => 1];
    checkOrder(Deepglot\Support\TranslationBlocks::retirePreviousGeneration($identity)
        && !isset($opts[CURSOR]['switching']), 'A paused language keeps an abandoned switch');
} finally {
    exec('rm -rf ' . escapeshellarg(WP_ROCKET_CACHE_PATH));
}
echo "SwitchOrderTest: OK\n";
