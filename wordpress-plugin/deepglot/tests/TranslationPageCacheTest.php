<?php

use Deepglot\Api\Client;
use Deepglot\Config\Options;
use Deepglot\Support\TranslationBlocks;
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
    if ($key === ($GLOBALS['failSlot'] ?? null)) return false;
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
    // A page that cannot be removed does not keep all others out of the page cache. A slow
    // request that has rendered the former text stores nothing, not even after further attempts.
    file_put_contents($files[0], 'Before');
    $failDelete = true;
    $slow = [get_option($cursor)];
    foreach (['Four', 'Five'] as $attempt) {
        checkPage(!$run(4, 'en', $attempt, ['/en/']) && get_option($cursor)['cursor'] === '3'
            && $cache->get('Sample', 'de', 'en') === $attempt, 'A failed purge must be retried.');
        foreach ($slow as $former) checkPage(!TranslationBlocks::storable($former), 'A page with the former text may be stored.');
        checkPage(TranslationBlocks::storable($slow[] = get_option($cursor)), 'A failed purge keeps other pages out of the page cache.');
    }
    $failDelete = false;
    checkPage($run(4, 'en', 'Before', ['/en/']) && !file_exists($files[0])
        && !array_diff_key(get_option($cursor), ['identity' => 1, 'cursor' => 1, 'editEpoch' => 1, 'fence' => 1]), 'The retry has left a mark behind.');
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
    foreach ([0, 2] as $epoch) foreach ([false, true] as $existingEpoch) {
        $GLOBALS['cacheValues'] = [];
        $options = [TranslationCache::LANGUAGE_EPOCHS_OPTION => ['en' => $epoch],
            $cursor => ['cursor' => '8', 'identity' => 'fixture'] + ($existingEpoch ? ['editEpoch' => '5'] : [])];
        $base = 'dgv1_' . sha1('de|en|Sample') . ($epoch ? '_e' : '');
        $guard = $base . '_edit_' . ($existingEpoch ? '5' : '9');
        $cache->set('Sample', 'de', 'en', 'Machine');
        $urls = [];
        foreach ([$guard, $base] as $failSlot) {
            checkPage(!$run(9, 'en', 'Current', ['/en/']) && $options[$cursor]['cursor'] === '8' && !$urls
                && $cache->get('Sample', 'de', 'en') === 'Machine', 'Failed first protected edit leaked the new value.');
        }
        unset($failSlot);
        checkPage($run(9, 'en', 'Current', ['/en/']) && $cache->get('Sample', 'de', 'en') === 'Current'
            && $options[$cursor]['cursor'] === '9' && count($urls) === 1, 'First edit retry failed.');
        $failSlot = $guard;
        $before = $GLOBALS['cacheValues'];
        checkPage(!$run(10, 'en', 'Later', ['/en/']) && $GLOBALS['cacheValues'] == $before && $cache->get('Sample', 'de', 'en') === 'Current'
            && $options[$cursor]['cursor'] === '9' && count($urls) === 1, 'Failed subsequent edit leaked.');
        unset($failSlot);
        checkPage($run(10, 'en', 'Later', ['/en/']) && $cache->get('Sample', 'de', 'en') === 'Later',
            'Subsequent retry failed.');
    }
    foreach (['cold', 'legacy', 'upgrade'] as $fixture) {
        $GLOBALS['cacheValues'] = [];
        $epoch = $fixture === 'upgrade' ? 2 : 0;
        $options = [TranslationCache::LANGUAGE_EPOCHS_OPTION => ['en' => $epoch],
            $cursor => ['cursor' => '8', 'identity' => 'fixture', 'editEpoch' => '5']];
        if ($fixture === 'legacy') $GLOBALS['cacheValues']['dg_' . sha1('de|en|Sample')] = 'Old';
        if ($fixture === 'upgrade') {
            $options[TranslationCache::LANGUAGE_EPOCHS_OPTION]['en'] = 0;
            $cache->set('Sample|2', 'de', 'en', 'Old');
            $options[TranslationCache::LANGUAGE_EPOCHS_OPTION]['en'] = 2;
            $options['deepglot_epoch_upgrade_01218'] = ['until' => time() + 120, 'epochs' => ['en' => 2]];
        }
        $old = $fixture === 'cold' ? null : 'Old';
        checkPage($cache->get('Sample', 'de', 'en') === $old, 'Fixture did not reproduce prior value');
        $urls = [];
        $failSlot = 'dgv1_' . sha1('de|en|Sample') . ($epoch ? '_e' : '');
        $before = $GLOBALS['cacheValues'];
        checkPage(!$run(9, 'en', 'Current', ['/en/']) && $options[$cursor]['cursor'] === '8' && !$urls
            && $cache->get('Sample', 'de', 'en') === $old && $GLOBALS['cacheValues'] == $before,
            'Failed base write leaked the new protected value for ' . $fixture);
        unset($failSlot);
        checkPage($run(9, 'en', 'Current', ['/en/']) && $cache->get('Sample', 'de', 'en') === 'Current',
            'First protected edit retry failed for ' . $fixture);
    }
} finally {
    foreach ($files as $file) {
        if (is_file($file)) unlink($file);
        for ($dir = dirname($file); str_starts_with($dir, WP_ROCKET_CACHE_PATH) && @rmdir($dir); $dir = dirname($dir)) {}
    }
}
echo "TranslationPageCacheTest: OK\n";
