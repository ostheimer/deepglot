<?php
use Deepglot\Api\Client;
use Deepglot\Config\Options;
use Deepglot\Support\TranslationCache;
use Deepglot\Sync\SettingsSync;
require_once __DIR__ . '/../includes/Autoloader.php';
(new Deepglot\Autoloader(__DIR__ . '/../includes'))->register();
define('DAY_IN_SECONDS', 86400);
const CURSOR = 'deepglot_url_cache_invalidation_cursor';
function get_site_url() { return 'https://example.invalid'; }
function get_option($key, $default = false) { return $GLOBALS['opts'][$key] ?? $default; }
function update_option($key, $value, $autoload = false) {
    if (str_starts_with($key, 'deepglot_group_') && !empty($GLOBALS['failPage'])) return false;
    if ($key === CURSOR && ++$GLOBALS['writes'] === $GLOBALS['failure']) return false;
    $GLOBALS['opts'][$key] = $value;
    return true;
}
function get_transient($key) { return $GLOBALS['values'][$key] ?? false; }
function set_transient($key, $value, $ttl) {
    if (isset($GLOBALS['interrupt'])) {
        $callback = $GLOBALS['interrupt'];
        unset($GLOBALS['interrupt']);
        $callback();
    }
    $GLOBALS['values'][$key] = $value;
    return true;
}
function delete_transient($key) { unset($GLOBALS['values'][$key]); return true; }
function delete_option($key) { unset($GLOBALS['opts'][$key]); return true; }
function apply_filters($hook, $value) { return $value; }
function untrailingslashit($value) { return rtrim($value, '/'); }
function do_action($hook, $url = null) {
    if ($hook === 'litespeed_purge_url') $GLOBALS['urls'][] = $url;
    if ($hook === 'litespeed_purge_all') throw new RuntimeException('Unexpected site purge.');
}
function checkBlock($ok, $message) { if (!$ok) throw new RuntimeException($message); }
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
$source = ['Die rote', 'Blume', 'steht', 'neben', 'dem Haus.'];
$before = ['Die rote', 'flower', 'steht', 'neben', 'dem Haus.'];
$after = ['The red', 'flower', 'stands', 'next to', 'the house.'];
$page = static function ($id, $texts) use ($source) {
    $members = [];
    foreach ($texts as $i => $value) {
        $members[] = ['cacheKey' => sha1('de|en|' . $source[$i])] +
            ($source[$i] === $value ? ['useSource' => true] : ['value' => $value]);
    }
    return ['id' => (string) $id, 'targetLang' => 'en', 'cacheKey' => sha1('block'), 'urlPath' => '/en/flowers/',
        'block' => ['version' => 1, 'sourceLang' => 'de', 'receipt' => hash('sha256', (string) $id),
            'count' => count($members), 'members' => $members]];
};
$run = static function ($entry, $cursor) use ($apply, $sync, $identity) {
    return $apply->invoke($sync, ['cacheInvalidations' => ['entries' => [$entry]]], $identity, (string) $cursor);
};
$read = static function () use ($source) {
    return array_values((new TranslationCache())->getMany($source, 'de', 'en'));
};
foreach ([0, 2] as $epoch) foreach ([false, true] as $warm) {
    $values = $urls = [];
    $writes = $failure = 0;
    $opts = [TranslationCache::LANGUAGE_EPOCHS_OPTION => ['en' => $epoch],
        Options::OPTION_KEY => ['api_key' => $config->getApiKey(), 'api_base_url' => $config->getApiBaseUrl()]];
    $cache = new TranslationCache();
    if ($warm) $cache->setMany(array_combine($source, $before), 'de', 'en');
    $cache->set('Nachbar', 'de', 'en', 'Neighbor');
    $cache->set('steht', 'de', 'fr', 'est');
    checkBlock($run($page(1, $before), 0) && $read() === $before, 'Complete preparation required');
    $bad = $page(2, $after);
    unset($bad['block']['members'][1]);
    checkBlock(!$run($bad, 1) && $read() === $before, 'Missing member');
    $bad = $page(2, $after);
    $bad['block']['members'][1]['useSource'] = true;
    checkBlock(!$run($bad, 1), 'Mixed representation');
    foreach ([[2, $after, $before], [3, $before, $after]] as [$id, $next, $old]) {
        $prior = $opts[CURSOR];
        foreach ([1, 2, 3] as $failure) {
            $opts[CURSOR] = $prior;
            $writes = 0;
            checkBlock(!$run($page($id, $next), $id - 1), 'Failed write reported success');
            checkBlock($read() === ($failure < 3 ? $old : $next), 'Partial visibility');
            checkBlock($opts[CURSOR]['cursor'] === (string) ($id - 1), 'Premature acknowledgement');
            checkBlock($failure === 3 || $opts[CURSOR] === $prior, 'A failed switch must leave the page cacheable');
        }
        $failure = 0;
        checkBlock($run($page($id, $next), $id - 1) && $read() === $next, 'Retry failed');
        checkBlock(!$run($page($id, $old), $id - 1) && $read() === $next, 'Stale delivery');
        checkBlock(!$cache->set('steht', 'de', 'en', 'Late') && $read() === $next, 'Late reply');
    }
    checkBlock($cache->get('Nachbar','de','en') === 'Neighbor' && $cache->get('steht','de','fr') === 'est', 'Scope');
    checkBlock(array_unique($urls) === ['https://example.invalid/en/flowers/'], 'Page scope');
}

function w3tc_flush_url($url) {
    // The first purge comes before the new text is visible, the last one after it.
    $GLOBALS['atPurge'] = (new TranslationCache())->get('steht','de','en');
}
$regular = ['id' => '4', 'targetLang' => 'en', 'cacheKey' => sha1('de|en|steht'), 'urlPath' => '/en/flowers/',
    'replacement' => ['sourceLang' => 'de', 'value' => 'remains', 'paths' => ['/en/flowers/']]];
checkBlock($run($regular, 3) && empty($opts[CURSOR]['blockReceipt']), 'Regular override not retired');
checkBlock($atPurge === 'remains', 'Old override at the last purge');
$regular['replacement']['value'] = 'stale';
checkBlock(!$run($regular, 3) && $cache->get('steht','de','en') === 'remains', 'Rejected replay wrote a stale value');
$before[2] = 'remains';
checkBlock($read() === $before, 'Other overrides lost');
unset($expectedAtPurge);
checkBlock($apply->invoke($sync, ['cacheInvalidations' => ['entries' => [], 'skippedTo' => '5', 'hasMore' => true]],
    $identity, '4') && $opts[CURSOR]['cursor'] === '5' && !isset($opts[CURSOR]['blockReceipt']) && $read() === $before,
    'Skip changed a value or created a false receipt');

$regular['id'] = '6';
$regular['replacement']['value'] = 'first';
$later = $regular;
$later['id'] = '7';
$later['replacement']['value'] = 'second';
$interrupt = static function () use ($run, $later) {
    checkBlock(!$run($later, 5), 'A competing writer entered during a transient write');
};
checkBlock($run($regular, 5) && !isset($interrupt), 'First edit failed');
checkBlock($run($later, 6) && $cache->get('steht','de','en') === 'second', 'Later edit failed');
checkBlock(!$run($regular, 5) && $cache->get('steht','de','en') === 'second', 'Late edit replaced confirmed value');

$opts[CURSOR] = ['identity' => $identity, 'cursor' => '6'];
checkBlock(Client::cacheCursorFor($opts[CURSOR], $identity) === '0', 'Old client lost values without replay');
checkBlock($run($page(1, $after), 0) && $read() === $after, 'Re-upgrade failed');
$opts[TranslationCache::LANGUAGE_EPOCHS_OPTION]['en']++;
checkBlock(!$run($page(2, $before), 1), 'Accepted a stale language generation');
checkBlock(\Deepglot\Support\TranslationBlocks::retirePreviousGeneration($identity)
    && $opts[CURSOR]['cursor'] === '1' && empty($opts[CURSOR]['blocks']) && !isset($opts[CURSOR]['blockReceipt']),
    'Removing English lost project feed progress or kept the old acknowledgement');
$french = ['id' => '2', 'cacheKey' => sha1('de|fr|Rose'), 'targetLang' => 'fr',
    'replacement' => ['sourceLang' => 'de', 'value' => 'rose', 'paths' => []]];
checkBlock($run($french, 1) && $cache->get('Rose','de','fr') === 'rose', 'French edit stalled after removing English');
checkBlock($run($page(3, $before), 2) && $read() === $before, 'Fresh English generation failed');
$normal = $opts;
$opts[Options::OPTION_KEY]['target_language_generations'] = ['en' => 'same-row'];
$opts[Options::OPTION_KEY]['target_languages'] = ['en', 'fr'];
checkBlock($run($page(4, $after), 3), 'Failed to prepare before pause');
$opts[Options::OPTION_KEY]['target_languages'] = ['fr'];
$opts[TranslationCache::LANGUAGE_EPOCHS_OPTION]['en']++;
checkBlock(\Deepglot\Support\TranslationBlocks::retirePreviousGeneration($identity)
    && Client::cacheCursorFor($opts[CURSOR], $identity) === '4' && !isset($opts[CURSOR]['blockReceipt']), 'Pause rewound other targets');
$french['id'] = '5';
checkBlock($run($french, 4), 'French edit during pause');
$opts[Options::OPTION_KEY]['target_languages'] = ['en', 'fr'];
checkBlock(Client::cacheCursorFor($opts[CURSOR], $identity) === '0' && $run($page(4, $after), 0)
    && $read() === $after && $opts[CURSOR]['cursor'] === '4', 'Reactivation failed to recover the same generation');
unset($opts[CURSOR]);
$opts[Options::OPTION_KEY]['target_languages'] = ['fr'];
$inactive = ['entries' => [], 'skippedTo' => '4', 'hasMore' => true, 'pausedGeneration' => 'same-row'];
checkBlock($apply->invoke($sync, ['cacheInvalidations' => $inactive], $identity, '0')
    && $run($french, 4), 'Paused English blocked a cold French reader');
$opts[Options::OPTION_KEY]['target_languages'] = ['en', 'fr'];
checkBlock(Client::cacheCursorFor($opts[CURSOR], $identity) === '0', 'Cold reader lost the paused generation');
$opts[Options::OPTION_KEY]['target_language_generations'] = ['en' => 'another-row'];
checkBlock(Client::cacheCursorFor($opts[CURSOR], $identity) === '5', 'Recreated language replayed stale values');
$opts = $normal;
// A small preparation must never make the next full edit impossible.
$small = $opts;
$afterId = 3;
$long = str_repeat('x', 8000);
foreach (range(1, 16) as $group) {
    $members = [];
    foreach (range(1, 8) as $part) {
        $members[] = ['cacheKey' => sha1("de|en|$group-$part"), 'useSource' => true];
    }
    foreach ([true, false] as $prepare) {
        $payload = $page($afterId + 1, $after);
        $payload['block']['count'] = 8;
        $payload['block']['members'] = $prepare ? $members : array_map(
            static fn($m) => ['cacheKey' => $m['cacheKey'], 'value' => $long], $members);
        if ($group === 13 && !$prepare) {
            $failPage = true;
            checkBlock(!$run($payload, $afterId) && $opts[CURSOR]['cursor'] === (string) $afterId
                && $cache->get('13-1', 'de', 'en') === '13-1', 'Failed staging exposed an incomplete edit');
            $failPage = false;
        }
        checkBlock($run($payload, $afterId), "Long group stalled at $group");
        $afterId++;
        checkBlock($cache->get("$group-1", 'de', 'en') === ($prepare ? "$group-1" : $long), 'Partial large edit');
    }
}
checkBlock($cache->get('1-1','de','en') === $long, 'Lost earlier large edit');
$regular['id'] = (string) ($afterId + 1);
checkBlock($run($regular, $afterId) && $cache->get('steht','de','en') === 'first', 'Feed blocked after large page');
checkBlock($cache->get('16-8','de','en') === $long, 'Single edit discarded a different group');
$past = $opts[CURSOR];
$afterId++;
foreach (['new A', 'new B'] as $label) {
    $payload['id'] = (string) ($afterId + 1);
    $payload['block']['members'][0]['value'] = $label;
    checkBlock($run($payload, $afterId), 'Rotating storage failed');
    $afterId++;
}
$oldRead = Deepglot\Support\TranslationBlocks::values($past);
checkBlock(base64_decode($oldRead[sha1('de|en|16-1')]) === 'new B', 'Stale slot prevented a complete read');
foreach ($opts as $name => $part) {
    if (str_starts_with($name, 'deepglot_group_')) checkBlock(strlen($part) <= 256 * 1024, 'Oversized page');
}
// A complete v2 group binds every part to its total, path and cursor.
$opts[Options::OPTION_KEY]['target_language_generations'] = ['en' => 'current'];
$opts[Options::OPTION_KEY]['target_languages'] = ['en'];
$chain = $page($afterId + 1, $after);
$chain['block']['version'] = 2;
$chain['block']['generation'] = 'current';
for ($i = count($source); $i < 118; $i++) {
    $chain['block']['members'][] = ['cacheKey' => sha1("de|en|Blume $i"), 'value' => "Flower $i"];
}
$chain['block']['count'] = 118;
foreach (array_chunk($chain['block']['members'], 16) as $index => $members) {
    $part = array_map(fn($m) => [$m['cacheKey'], hash('sha256', $m['value'])], $members);
    $chain['block']['parts'][] = hash('sha256', json_encode([$chain['id'], $chain['urlPath'],
        $chain['block']['receipt'], 'current', 118, $index, $part], JSON_UNESCAPED_SLASHES));
}
$bad = $chain;
$bad['block']['count'] = 16;
$bad['block']['members'] = array_slice($bad['block']['members'], 0, 16);
$bad['block']['parts'] = [$bad['block']['parts'][0]];
checkBlock(!$run($bad, $afterId), 'Truncated group published');
$bad = $chain;
$bad['block']['generation'] = 'previous';
checkBlock(!$run($bad, $afterId), 'Stale group published');
$bad = $chain;
$bad['block']['members'][88]['value'] = 'unrelated';
checkBlock(!$run($bad, $afterId), 'Changed group published');
checkBlock($run($chain, $afterId) && $read() === $after
    && $cache->get('Blume 117', 'de', 'en') === 'Flower 117', 'Complete chain not published');
checkBlock(!$run($chain, $afterId), 'Stale group replayed');

$opts = $small;
$regular['id'] = '6';

// Keep a request-local pre-switch option while another process has committed.
define('WP_ROCKET_CACHE_PATH', __DIR__ . '/no-cache-directory/');
function add_filter($hook, $callback, $priority) {
    if ($hook === 'do_rocket_generate_caching_files') $GLOBALS['rocketGuard'] = $callback;
}
function maybe_unserialize($value) { return $value; }
$wpdb = new class {
    public $options = 'test_options';
    public $last_error = '';
    public $stored;
    public function prepare($sql, $key) { return $key; }
    public function get_var($key) { return $key === CURSOR ? $this->stored : null; }
};
$wpdb->stored = $opts[CURSOR];
$wpdb->stored['cursor'] = '8';
$read();
checkBlock(!$rocketGuard(true), 'Rocket accepted an obsolete page');
$unchanged = $values;
checkBlock(!$run($regular, 3) && $values === $unchanged, 'Stale request modified storage before comparison');
$wpdb->stored = $opts[CURSOR];
checkBlock(!$rocketGuard(false) && $rocketGuard(true), 'Rocket guard changed a prior decision or blocked the current page');
checkBlock(!$run($regular, 3) && $values === $unchanged, 'Writer overlapped the Rocket file write');

echo "TranslationBlockTest: OK\n";
