<?php
define('ABSPATH', __DIR__ . '/');
function wp_parse_url($url, $part = -1) { return parse_url($url, $part); }
// Pipe real service pages through the bundled client with isolated cache storage.
use Deepglot\Api\Client;
use Deepglot\Config\Options;
use Deepglot\Support\TranslationCache;
use Deepglot\Sync\SettingsSync;

$includes = __DIR__ . '/../../wordpress-plugin/deepglot/includes';
require_once $includes . '/Autoloader.php';
(new Deepglot\Autoloader($includes))->register();
define('DAY_IN_SECONDS', 86400);
function get_site_url() { return 'https://example.invalid'; }
function get_option($key, $default = false) { return $GLOBALS['opts'][$key] ?? $default; }
function update_option($key, $value, $autoload = false) { $GLOBALS['opts'][$key] = $value; return true; }
function get_transient($key) { return $GLOBALS['values'][$key] ?? false; }
function set_transient($key, $value, $ttl) { $GLOBALS['values'][$key] = $value; return true; }
function delete_transient($key) { unset($GLOBALS['values'][$key]); return true; }
function apply_filters($hook, $value) { return $value; }
function do_action($hook, $url = null) {
    if ($hook === 'litespeed_purge_url') $GLOBALS['urls'][] = $url;
    if ($hook === 'litespeed_purge_all') throw new RuntimeException('Unexpected site purge.');
}
function rocket_clean_domain() { throw new RuntimeException('Unexpected global purge.'); }
$config = new class extends Options {
    public function getRoutingMode(): string { return "SUBDIRECTORY"; }
    public function getDomainMappings(): array { return []; }
    public function getUrlSlugMappings(): array { return []; }
    public function getSourceLanguage(): string { return 'de'; }
    public function getTargetLanguages(): array { return ['en', 'fr']; }
};
$cache = new TranslationCache();
$sync = new SettingsSync($config, new Client($config));
$apply = new ReflectionMethod($sync, 'applyCacheInvalidations');
if (PHP_VERSION_ID < 80100) $apply->setAccessible(true);
$fixture = json_decode(stream_get_contents(STDIN), true, 512, JSON_THROW_ON_ERROR);
foreach ([0, 2] as $epoch) {
    $values = [];
    $opts = [TranslationCache::LANGUAGE_EPOCHS_OPTION => ['en' => $epoch]];
    $source = $fixture['source'];
    $cache->set($source, 'de', 'en', 'Prior');
    $cache->set($source, 'de', 'fr', 'Autre');
    $cache->set('Nachbar', 'de', 'en', 'Neighbor');
    $cursor = '0';
    foreach ($fixture['pages'] as [$page, $expected, $expectedPaths]) {
        $urls = [];
        if (!$apply->invoke($sync, ['cacheInvalidations' => $page], 'fixture', $cursor)
            || $cache->get($source, 'de', 'en') !== $expected
            || $cache->get($source, 'de', 'fr') !== 'Autre'
            || $cache->get('Nachbar', 'de', 'en') !== 'Neighbor'
            || $urls !== array_map(fn($path) => 'https://example.invalid' . $path, $expectedPaths)) {
            throw new RuntimeException('Unexpected delivery, gap, or scope.');
        }
        $cursor = get_option('deepglot_url_cache_invalidation_cursor')['cursor'];
        if ($cursor !== end($page['entries'])['id']) throw new RuntimeException('Cursor mismatch.');
    }
}
echo "Checked both epochs";
