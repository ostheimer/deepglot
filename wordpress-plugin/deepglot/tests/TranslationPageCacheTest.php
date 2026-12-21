<?php

use Deepglot\Api\Client;
use Deepglot\Config\Options;
use Deepglot\Support\TranslationCache;
use Deepglot\Sync\SettingsSync;

require_once __DIR__ . '/../includes/Autoloader.php';
(new Deepglot\Autoloader(__DIR__ . '/../includes'))->register();

define('DAY_IN_SECONDS', 86400);
define('WP_ROCKET_CACHE_PATH', sys_get_temp_dir() . '/dg-pages-' . bin2hex(random_bytes(6)));
function get_site_url() { return 'https://example.invalid'; }
function get_option($key, $default = false) { return $GLOBALS['options'][$key] ?? $default; }
function update_option($key, $value, $autoload = false) { $GLOBALS['options'][$key] = $value; return true; }
function get_transient($key) { return $GLOBALS['cacheValues'][$key] ?? false; }
function set_transient($key, $value, $ttl) {
    if (empty($GLOBALS['failWrite'])) $GLOBALS['cacheValues'][$key] = $value;
    return true;
}
function delete_transient($key) { unset($GLOBALS['cacheValues'][$key]); return true; }
function apply_filters($hook, $value) { return $value; }
function do_action($hook, $url = null) {
    if ($hook === 'litespeed_purge_url') $GLOBALS['urls'][] = $url;
    if ($hook === 'litespeed_purge_all') throw new RuntimeException('Unexpected site purge.');
}
function rocket_clean_domain() { throw new RuntimeException('Unexpected domain purge.'); }
function wp_delete_file_from_directory($file, $dir) {
    return !empty($GLOBALS['failDelete']) || (dirname($file) === $dir && unlink($file));
}
function checkPage($ok, $message) { if (!$ok) throw new RuntimeException($message); }

$options = [TranslationCache::LANGUAGE_EPOCHS_OPTION => ['en' => 2]];
$config = new class extends Options {
    public function getSourceLanguage(): string { return 'de'; }
    public function getTargetLanguages(): array { return ['en', 'fr']; }
    public function getRoutingMode(): string { return 'SUBDOMAIN'; }
    public function getDomainMappings(): array { return ['fr' => 'fr.example.invalid']; }
    public function getUrlSlugMappings(): array { return ['en' => ['zweite' => 'second']]; }
};
$cache = new TranslationCache();
$sync = new SettingsSync($config, new Client($config));
$apply = new ReflectionMethod($sync, 'applyCacheInvalidations');
if (PHP_VERSION_ID < 80100) $apply->setAccessible(true);
$cursor = 'deepglot_url_cache_invalidation_cursor';
$run = static function ($id, $lang, $value, $paths) use ($sync, $apply, $cursor) {
    $event = [
        'id' => (string) $id, 'targetLang' => $lang, 'cacheKey' => sha1("de|$lang|Sample"),
        'urlPath' => $paths[0] ?? '',
        'replacement' => ['sourceLang' => 'de', 'value' => $value, 'paths' => $paths],
    ];
    return $apply->invoke($sync, ['cacheInvalidations' => ['entries' => [$event]]],
        'fixture', get_option($cursor)['cursor'] ?? '0');
};
$files = [];
try {
    foreach (['example.invalid/en/index.html', 'example.invalid/en/second/index-mobile-https.html_gzip',
        'example.invalid/en/second/child/index.html', 'example.invalid/en/unrelated/index.html',
        'fr.example.invalid/page/index.html', 'example.invalid/en/second/other.txt'] as $name) {
        $file = WP_ROCKET_CACHE_PATH . '/' . $name;
        if (!is_dir(dirname($file))) mkdir(dirname($file), 0700, true);
        file_put_contents($file, 'Before');
        $files[] = $file;
    }
    $cache->set('Sample', 'de', 'en', 'Before');
    $cache->set('Sample', 'de', 'fr', 'Avant');
    $paths = ['/en/', '/zweite/', '/en/second/', '/fr/page/', '//other.invalid/', '/%2e%2e/unrelated/',
        '/en/*', '/en/%2funrelated/', '/en/%252e%252e/', '/en/unrelated/?x', '/en/wp-admin/'];
    $failWrite = true;
    $urls = [];
    checkPage(!$run(1, 'en', 'After', $paths) && !get_option($cursor) && !$urls
        && $cache->get('Sample', 'de', 'en') === 'Before', 'A failed replacement must keep the previous hit.');
    $failWrite = false;
    $failDelete = true;
    checkPage(!$run(1, 'en', 'After', $paths) && !get_option($cursor)
        && $cache->get('Sample', 'de', 'en') === 'After', 'Retry file failures after installing the value.');
    $failDelete = false;
    checkPage($run(1, 'en', 'After', $paths) && get_option($cursor)['cursor'] === '1'
        && $urls === ['https://example.invalid/en/', 'https://example.invalid/en/second/']
        && array_map('file_exists', $files) === [false, false, true, true, true, true],
        'Only exact public page variants may be purged.');
    checkPage(!$cache->set('Sample', 'de', 'en', 'Late') && $cache->get('Sample', 'de', 'en') === 'After',
        'Late provider responses must not replace the manual correction.');
    checkPage($run(2, 'en', 'Before', []) && count($urls) === 2
        && $cache->get('Sample', 'de', 'en') === 'Before'
        && $cache->get('Sample', 'de', 'fr') === 'Avant', 'Undo without paths must not purge unrelated pages.');
    checkPage($run(3, 'fr', 'Après', ['/page/']) && !file_exists($files[4])
        && $cache->get('Sample', 'de', 'fr') === 'Après', 'Mapped domain not updated.');
    checkPage(!$run(4, 'en', ' ', ['/en/']) && get_option($cursor)['cursor'] === '3',
        'Invalid values must remain retryable.');
    // An older plugin advances the same cursor but knows only the ordinary transient.
    $options[$cursor] = ['identity' => 'fixture', 'cursor' => '4'];
    $cache->set('Sample', 'de', 'en', 'Downgrade');
    checkPage($cache->get('Sample', 'de', 'en') === 'Downgrade'
        && $run(5, 'fr', 'Encore', []) && $cache->get('Sample', 'de', 'en') === 'Downgrade',
        'Re-upgrading must not revive protected values superseded by older clients.');
    checkPage($run(6, 'en', 'Current', []), 'A fresh edit after re-upgrade must succeed.');
    $options[TranslationCache::LANGUAGE_EPOCHS_OPTION]['en']++;
    checkPage($cache->get('Sample', 'de', 'en') === null, 'A language change must retire protected edits.');
    checkPage($cache->deleteByDigest(sha1('de|fr|Sample')) && $cache->get('Sample', 'de', 'fr') === null,
        'A later explicit deletion must retire the manual value too.');
} finally {
    foreach ($files as $file) {
        if (is_file($file)) unlink($file);
        for ($dir = dirname($file); str_starts_with($dir, WP_ROCKET_CACHE_PATH) && @rmdir($dir); $dir = dirname($dir)) {}
    }
}
echo "TranslationPageCacheTest: OK\n";
