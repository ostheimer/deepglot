<?php

define('DAY_IN_SECONDS', 86400);
/** WP Rocket exposes its purge entry point before loading the helpers it calls. */
require_once __DIR__ . '/../includes/Support/TranslationCache.php';
require_once __DIR__ . '/../includes/Support/TranslationBlocks.php';
require_once __DIR__ . '/../includes/Support/TranslationEditions.php';
require_once __DIR__ . '/../includes/Api/Client.php';
require_once __DIR__ . '/../includes/Sync/SettingsSync.php';

use Deepglot\Sync\SettingsSync;

function get_option($key, $default = false) { return $GLOBALS['options'][$key] ?? $default; }
function update_option($key, $value, $autoload = null) { $GLOBALS['options'][$key] = $value; return true; }
function get_transient($key) { return $GLOBALS['transients'][$key] ?? false; }
function delete_transient($key) { unset($GLOBALS['transients'][$key]); return true; }

function add_action($hook, $callback, $priority = 10, $accepted = 1): void
{
    // WordPress coalesces the same named callback at the same hook and priority.
    $id = is_string($callback) ? $callback : spl_object_id($callback);
    $GLOBALS['hooks'][$hook][$priority][$id] = $callback;
}

function doing_action($hook): bool { return !empty($GLOBALS['running'][$hook]); }

function do_action($hook): void
{
    $GLOBALS['running'][$hook] = true;
    $callbacks = $GLOBALS['hooks'][$hook] ?? [];
    ksort($callbacks);
    foreach ($callbacks as $group) {
        foreach ($group as $callback) $callback();
    }
    unset($GLOBALS['running'][$hook]);
}

function rocket_clean_domain(): void
{
    if (!rocket_is_importing()) $GLOBALS['purges'][] = get_rocket_i18n_uri();
}

add_action('plugins_loaded', static function () {
    function rocket_is_importing(): bool { return false; }
    function get_rocket_i18n_uri(): string { return 'site'; }
}, 10);

$sync = (new ReflectionClass(SettingsSync::class))->newInstanceWithoutConstructor();
$apply = new ReflectionMethod($sync, 'applyCacheInvalidations');
$purge = new ReflectionMethod($sync, 'purgeMediaPageCaches');
if (PHP_VERSION_ID < 80100) {
    $apply->setAccessible(true);
    $purge->setAccessible(true);
}
$digest = sha1('de|en|Neutral');
$transients = ['dgv1_' . $digest => 'old'];
$purges = [];
add_action('plugins_loaded', static function () use ($sync, $apply, $purge, $digest) {
    $event = ['id' => '1', 'cacheKey' => $digest, 'targetLang' => 'en'];
    $apply->invoke($sync, ['cacheInvalidations' => ['entries' => [$event]]], 'fixture', '0');
    // A changed media mapping in the same refresh also requests a purge.
    $purge->invoke($sync);
}, 0);

do_action('plugins_loaded');
if ($purges !== [] || get_transient('dgv1_' . $digest) !== false
    || get_option('deepglot_url_cache_invalidation_cursor') !== ['identity' => 'fixture', 'cursor' => '1']) {
    throw new RuntimeException('Only the Rocket purge may wait for init, not deletion or cursor persistence.');
}
do_action('init');
if ($purges !== ['site']) throw new RuntimeException('Expected one deferred Rocket purge.');
$purge->invoke($sync);
if ($purges !== ['site', 'site']) throw new RuntimeException('Later purges must still run immediately.');

fwrite(STDOUT, "OK: early WP Rocket purge\n");
