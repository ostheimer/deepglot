<?php
/** Issue #446: a value replaced by a complete group must never come back from an older copy. */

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
function add_filter($hook, $callback, $priority) {}
function add_action($hook, $callback) { if ($hook === 'shutdown') $GLOBALS['atEnd'][] = $callback; }
function apply_filters($hook, $value) { return $value; }
function do_action($hook, $url = null) {}
function untrailingslashit($value) { return rtrim($value, '/'); }
function maybe_unserialize($value) { return $value; }
function wp_delete_file_from_directory($file, $dir) { return dirname($file) === $dir && unlink($file); }
function wp_cache_delete($key, $group) { $GLOBALS['reloaded'][] = $key; }
function wp_parse_args($value, $defaults) { return $value + $defaults; }
function wp_json_encode($value) { return json_encode($value); }
function is_wp_error($value) { return $value instanceof WP_Error; }
function wp_remote_request($url, $args) {
    $GLOBALS['requests'][] = [$url, $args['headers']];
    return ['body' => '{"from_words":[],"to_words":[]}'];
}
function wp_remote_retrieve_response_code($response) { return 200; }
function wp_remote_retrieve_body($response) { return $response['body']; }
function checkStale($ok, $message) { if (!$ok) throw new RuntimeException($message); }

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

// The observed failure shape: a shifted list, one value with an open marker.
$source = ['Erst die Rose.', 'Dann die Tulpe.', 'Zuletzt der Mohn.'];
$shifted = ['Then the tulip.', 'Finally the __DEEPGLOT_GLOSSARY_0__.', 'Zuletzt der Mohn.'];
$checked = ['First the rose.', 'Then the tulip.', 'Finally the poppy.'];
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
$directory = WP_ROCKET_CACHE_PATH . '/example.invalid/en/flowers';
$file = $directory . '/index-https.html_gzip';

try {
    mkdir($directory, 0700, true);
    foreach ([0, 2] as $epoch) {
        $values = [];
        $opts = [TranslationCache::LANGUAGE_EPOCHS_OPTION => ['en' => $epoch],
            Options::OPTION_KEY => ['api_key' => $config->getApiKey(), 'api_base_url' => $config->getApiBaseUrl()]];
        $cache = new TranslationCache();
        $cache->setMany(array_combine($source, $shifted), 'de', 'en');
        $cache->set('Nachbar', 'de', 'en', 'Neighbor');
        $cache->set($source[0], 'de', 'fr', 'La rose');
        checkStale($cache->get($source[1], 'de', 'en') === $shifted[1], 'Fixture must reproduce the shifted value');

        // An older copy that cannot be removed keeps the event unacknowledged.
        $failTransientDelete = true;
        checkStale(!$run($entry(1, $checked), '0') && empty($opts[CURSOR]['blockReceipt']), 'Acknowledged with an old copy left');
        checkStale(array_values($cache->getMany($source, 'de', 'en')) === $checked, 'Interrupted switch lost the checked group');
        $failTransientDelete = false;

        file_put_contents($file, 'previous page');
        clearstatcache();
        $written = filemtime($file);
        // The first attempt already committed the values; the retry completes it.
        checkStale($run($entry(1, $checked), '0') && !file_exists($file), 'Retry failed');
        checkStale(time() > $written, 'A new page could share the modification second of the removed page');
        checkStale(array_values($cache->getMany($source, 'de', 'en')) === $checked, 'Group incomplete');

        // The group is lost or unreadable: a miss is refetched, the old value is wrong.
        $intact = $opts[CURSOR];
        unset($opts[CURSOR]);
        foreach ($source as $text) checkStale($cache->get($text, 'de', 'en') === null, 'Lost group revealed an old value');
        $opts[CURSOR] = ['blocks' => ['pages' => [
            'a' => ['slot' => 0, 'count' => 1, 'hash' => 'damaged']]]] + $intact;
        foreach ($source as $text) checkStale($cache->get($text, 'de', 'en') === null, 'Damaged group revealed an old value');
        checkStale($cache->get('Nachbar', 'de', 'en') === 'Neighbor' && $cache->get($source[0], 'de', 'fr') === 'La rose',
            'Unrelated values were removed');

        // Each translation request names the state the page is rendered with,
        // so that the service can answer with that same edition.
        foreach ([[$intact, '1'], [[], '0'], [['cursor' => '7'] + $intact, '7']] as [$record, $cursor]) {
            $opts[CURSOR] = $record;
            $requests = [];
            (new Client($config))->translate(['Nachbar'], 'de', 'en');
            checkStale(($requests[0][1]['X-Deepglot-Cursor'] ?? null) === $cursor, 'Request does not name its state ' . $cursor);
        }

        // A request that started before the switch still holds the old option.
        $opts[CURSOR] = [];
        $wpdb = new class {
            public $options = 'test_options';
            public $last_error = '';
            public $stored;
            public function prepare($sql, $key) { return $key; }
            public function get_var($key) { return $key === CURSOR ? $this->stored : null; }
        };
        $wpdb->stored = $intact;
        $reloaded = $atEnd = [];
        $late = $cache->setMany([$source[1] => $shifted[1], 'Nachbar' => 'Neighbour'], 'de', 'en');
        checkStale($late === [$source[1] => false, 'Nachbar' => true], 'Late write not distinguished');
        checkStale($cache->set($source[0], 'de', 'en', $shifted[0]) === false, 'Late single write accepted');
        checkStale($reloaded === [], 'A running request must keep the state it started with');
        foreach ($atEnd as $callback) $callback();
        checkStale(in_array(CURSOR, $reloaded, true), 'A stale object cache must be reloaded, or every request refetches');
        $wpdb->last_error = 'lost connection';
        checkStale($cache->set($source[2], 'de', 'en', $shifted[2]) === false, 'Unverifiable write accepted');
        $wpdb = null;
        foreach ($source as $text) checkStale($cache->get($text, 'de', 'en') === null, 'Late write restored an old value');

        // A writer that passed every check pauses in the regular WordPress
        // filter. Meanwhile the group is switched on, cleaned and acknowledged.
        $values = [];
        unset($opts[CURSOR], $opts[Client::BLOCK_OWNER], $opts['deepglot_switch_tokens']);
        $late = new TranslationCache();
        checkStale($late->getMany($source, 'de', 'en') === [], 'Fixture must start empty');
        $beforeStore = static function () use ($run, $entry, $checked) {
            checkStale($run($entry(1, $checked), '0') && isset($GLOBALS['opts'][CURSOR]['blockReceipt']), 'Switch failed');
        };
        $late->set($source[1], 'de', 'en', $shifted[1]);
        checkStale($beforeStore === null && in_array(true, array_map('is_string', $values), true), 'Late writer did not store');
        // An older plugin version stores values without any token.
        $older = 'dgv1_' . sha1('de|en|' . $source[2]);
        $values[$older] = 'deepglot-cache:v1:' . rtrim(strtr(base64_encode($shifted[2]), '+/', '-_'), '=')
            . ':' . hash('sha256', $older . "\0" . $shifted[2]);
        $values['dg_' . sha1('de|en|' . $source[0])] = $shifted[0];

        $damage = static fn(array $record): array => ['blocks' => ['pages' => array_fill_keys(
            str_split('0123456789abcdef'), ['slot' => 0, 'count' => 1, 'hash' => 'damaged']
        )]] + $record;
        $states = static function (string $label) use (&$opts, $source, $checked, $damage) {
            $intact = $opts[CURSOR];
            $read = static fn(): array => (new TranslationCache())->getMany($source, 'de', 'en');
            checkStale(array_values($read()) === $checked, "$label: intact group");
            $opts[CURSOR] = $damage($intact);
            checkStale($read() === [], "$label: missing page revealed an old value");
            foreach (str_split('0123456789abcdef') as $prefix) $opts["deepglot_group_{$prefix}_0_0"] = 'unreadable';
            checkStale($read() === [], "$label: unreadable page revealed an old value");
            foreach (str_split('0123456789abcdef') as $prefix) unset($opts["deepglot_group_{$prefix}_0_0"]);
            unset($opts[CURSOR]);
            checkStale($read() === [], "$label: lost selection revealed an old value");
            $opts[CURSOR] = $intact;
        };
        $states('Late writer');

        // Later events must not forget the switch.
        checkStale($apply->invoke($sync, ['cacheInvalidations' => ['entries' => [], 'skippedTo' => '2', 'hasMore' => true]],
            $identity, '1'), 'Skip failed');
        $states('After a skip');
        checkStale($run(['id' => '3', 'targetLang' => 'fr', 'cacheKey' => sha1('de|fr|Rose'),
            'replacement' => ['sourceLang' => 'de', 'value' => 'rose', 'paths' => []]], '2'), 'Other edit failed');
        $states('After another edit');

        // Waiting for the service is the usual case: looked up before the switch,
        // stored long after it, while the group cannot be read.
        $early = new TranslationCache();
        $intact = $opts[CURSOR];
        $opts[CURSOR] = [];
        $copy = $opts['deepglot_switch_tokens'];
        unset($opts['deepglot_switch_tokens']);
        $early->getMany($source, 'de', 'en');
        $opts['deepglot_switch_tokens'] = $copy;
        $opts[CURSOR] = $damage($intact);
        checkStale($early->set($source[1], 'de', 'en', $shifted[1]), 'Writer must reach the storage');
        $opts[CURSOR] = $intact;
        $states('Answer of the service after the switch');

        // A request that begins after the switch can store and read again.
        $intact = $opts[CURSOR];
        $opts[CURSOR] = $damage($intact);
        $next = new TranslationCache();
        checkStale($next->getMany($source, 'de', 'en') === [] && $next->set($source[1], 'de', 'en', $checked[1])
            && (new TranslationCache())->get($source[1], 'de', 'en') === $checked[1], 'Current value not reusable');
        // The next switch retires this one, too.
        $opts[CURSOR] = $intact;
        checkStale($run($entry(4, $checked), '3'), 'Second switch failed');
        $states('After a second switch');
    }
} finally {
    if (is_file($file)) unlink($file);
    for ($dir = $directory; str_starts_with($dir, WP_ROCKET_CACHE_PATH) && @rmdir($dir); $dir = dirname($dir)) {}
}
echo "StaleBlockValueTest: OK\n";
