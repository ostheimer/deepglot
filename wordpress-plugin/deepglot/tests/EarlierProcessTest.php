<?php
/** Issue #506: a process that has read the position before its loss never takes back what visitors have seen since. */

use Deepglot\Api\Client;
use Deepglot\Config\Options;
use Deepglot\Support\TranslationBlocks;
use Deepglot\Support\TranslationCache;
use Deepglot\Support\TranslationEditions;
use Deepglot\Sync\SettingsSync;

require_once __DIR__ . '/../includes/Autoloader.php';
(new Deepglot\Autoloader(__DIR__ . '/../includes'))->register();

define('DAY_IN_SECONDS', 86400);
const CURSOR = 'deepglot_url_cache_invalidation_cursor';
const COPY = 'deepglot_cache_position_copy';
const ACTIVE = 'deepglot_active_editions';
const UUID = '00000000-0000-4000-8000-000000000001';

final class EarlierDb
{
    public $options = 'test_options';
    public $last_error = '';
    public function prepare($sql, ...$values) { return count($values) > 1 ? $values : $values[0]; }
    /** Like WordPress: an empty value looks like a missing row. */
    public function get_var($key) { if ($callback = $GLOBALS['atRead']) $callback($key); return ($GLOBALS['db'][$key] ?? '') === '' ? null : $GLOBALS['db'][$key]; }
    public function get_row($key) { return isset($GLOBALS['db'][$key]) ? (object) ['option_value' => $GLOBALS['db'][$key]] : null; }
    /** Only INSERT IGNORE. */
    public function query($values)
    {
        if ($callback = $GLOBALS['atWrite']) $callback($values[0]);
        if (isset($GLOBALS['db'][$values[0]]) || $GLOBALS['failing'] === $values[0]) return 0;
        $GLOBALS['db'][$values[0]] = $values[1];
        return 1;
    }
    public function update($table, $data, $where)
    {
        if ($callback = $GLOBALS['atWrite']) $callback($where['option_name']);
        if (($GLOBALS['db'][$where['option_name']] ?? null) !== $where['option_value'] || $GLOBALS['failing'] === $where['option_name']) return 0;
        $GLOBALS['db'][$where['option_name']] = $data['option_value'];
        return 1;
    }
    public function delete($table, $where)
    {
        if (($GLOBALS['db'][$where['option_name']] ?? null) !== $where['option_value']) return 0;
        unset($GLOBALS['db'][$where['option_name']]);
        return 1;
    }
}
$wpdb = new EarlierDb();
$db = $memory = $feed = $asked = $persistent = [];
$atRead = $atWrite = $atRequest = $failing = null;
// A persistent object cache is shared, but each request also remembers what it has read from it.
$shared = $down = false;
// Names an object cache lists as absent although it also holds their value.
$absent = [];
$serviceGeneration = 'generation-1';

function get_site_url() { return 'https://example.invalid'; }
function maybe_serialize($value) { return is_array($value) ? serialize($value) : $value; }
function maybe_unserialize($value) { return is_string($value) && preg_match('/^a:\d+:.*[;}]$/s', $value) ? @unserialize($value) : $value; }
function wp_using_ext_object_cache() { return $GLOBALS['shared']; }
function get_option($key, $default = false)
{
    global $memory, $persistent, $shared;
    if (!array_key_exists($key, $memory)) {
        if ($shared && array_key_exists($key, $persistent)) $memory[$key] = $persistent[$key];
        else {
            if ($callback = $GLOBALS['atRead']) $callback($key);
            $memory[$key] = $GLOBALS['db'][$key] ?? null;
            if ($shared) $persistent[$key] = $memory[$key];
        }
    }
    return $memory[$key] === null ? $default : maybe_unserialize($memory[$key]);
}
function update_option($key, $value, $autoload = null)
{
    $old = get_option($key, null);
    if ($old === $value || ($old !== null && !isset($GLOBALS['db'][$key]))) return false;
    if ($callback = $GLOBALS['atWrite']) $callback($key);
    if ($GLOBALS['failing'] === $key) return false;
    $GLOBALS['db'][$key] = $GLOBALS['memory'][$key] = maybe_serialize($value);
    if ($GLOBALS['shared']) $GLOBALS['persistent'][$key] = $GLOBALS['db'][$key];
    return true;
}
function add_option($key, $value, $deprecated = '', $autoload = null)
{
    return get_option($key, null) !== null || isset($GLOBALS['db'][$key]) ? false : update_option($key, $value);
}
function delete_option($key)
{
    if (!isset($GLOBALS['db'][$key])) return false;
    if ($callback = $GLOBALS['atWrite']) $callback($key);
    unset($GLOBALS['db'][$key], $GLOBALS['memory'][$key], $GLOBALS['persistent'][$key]);
    return true;
}
function wp_cache_get($key, $group, $force = false)
{
    $known = $force && $GLOBALS['shared'] ? $GLOBALS['persistent'] : $GLOBALS['memory'];
    if ($key !== 'notoptions') {
        if ($force && $callback = $GLOBALS['atRead']) {
            $callback($key);
            $known = $GLOBALS['shared'] ? $GLOBALS['persistent'] : $GLOBALS['memory'];
        }
        return $known[$key] ?? false;
    }
    return array_fill_keys(array_merge(array_keys($known, null, true), $GLOBALS['absent']), true);
}
function wp_cache_set($key, $value, $group)
{
    $GLOBALS['absent'] = array_values(array_filter($GLOBALS['absent'], static fn($name) => isset($value[$name])));
    foreach (['memory', 'persistent'] as $layer) {
        foreach ($GLOBALS[$layer] as $name => $known) if ($known === null && !isset($value[$name])) unset($GLOBALS[$layer][$name]);
    }
}
function wp_cache_delete($key, $group)
{
    foreach (['memory', 'persistent'] as $layer) if (($GLOBALS[$layer][$key] ?? null) !== null) unset($GLOBALS[$layer][$key]);
}
function get_transient($key) { return get_option('_transient_' . $key); }
function set_transient($key, $value, $ttl) { return update_option('_transient_' . $key, $value); }
function delete_transient($key) { return delete_option('_transient_' . $key); }
function add_action($hook, $callback) {}
function apply_filters($hook, $value) { return $value; }
function do_action($hook, $url = null) {}
function untrailingslashit($value) { return rtrim($value, '/'); }
function wp_parse_args($value, $defaults) { return $value + $defaults; }
function wp_json_encode($value) { return json_encode($value); }
function is_wp_error($value) { return $value instanceof WP_Error; }
function __($text, $domain) { return $text; }
final class WP_Error { public function get_error_message() { return 'unreachable'; } public function get_error_code() { return 'down'; } public function get_error_data() { return []; } }
function wp_next_scheduled($hook, $args) { return $GLOBALS['scheduled'] ?? false; }
function wp_schedule_single_event($time, $hook, $args) { $GLOBALS['scheduled'] = $time; }
function wp_remote_retrieve_response_code($response) { return 200; }
function wp_remote_retrieve_body($response) { return $response['body']; }
/** Like the service: one group alone, or the following single edits together. */
function wp_remote_request($url, $args)
{
    if ($callback = $GLOBALS['atRequest']) $callback();
    if ($GLOBALS['down']) return new WP_Error();
    parse_str((string) parse_url($url, PHP_URL_QUERY), $query);
    $after = (int) $query['cache_after'];
    $GLOBALS['asked'][] = $after;
    $entries = [];
    $next = array_filter($GLOBALS['feed'], static fn($id) => $id > $after, ARRAY_FILTER_USE_KEY);
    foreach ($next as $entry) {
        if (isset($entry['block']) && $entries) break;
        $entries[] = $entry;
        if (isset($entry['block'])) break;
    }
    return ['body' => json_encode(['project' => $GLOBALS['serviceGeneration'],
        'cacheInvalidations' => ['entries' => $entries, 'hasMore' => count($next) > count($entries)]])];
}
function checkEarlier($ok, $message) { if (!$ok) throw new RuntimeException($message); }

function elsewhere(callable $run)
{
    $mine = $GLOBALS['memory'];
    $GLOBALS['memory'] = [];
    try { return $run(); } finally { $GLOBALS['memory'] = $mine; }
}

$settings = ['enabled' => true, 'api_key' => 'fixture', 'api_base_url' => 'https://service.invalid', 'source_language' => 'de',
    'target_languages' => ['en'], 'target_language_generations' => ['en' => 'generation-1']];
$config = new class extends Options {
    public function getRoutingMode(): string { return 'SUBDIRECTORY'; }
    public function isEnabled(): bool { return true; }
    public function getDomainMappings(): array { return []; }
    public function getUrlSlugMappings(): array { return []; }
    public function getSourceLanguage(): string { return 'de'; }
    public function getTargetLanguages(): array { return ['en']; }
    public function getApiKey(): string { return get_option(self::OPTION_KEY)['api_key']; }
    public function getApiBaseUrl(): string { return get_option(self::OPTION_KEY)['api_base_url']; }
    public function applyRuntimeConfig(array $runtimeConfig, ?string $key = null, ?string $url = null): bool
    {
        update_option(self::OPTION_KEY, ['target_language_generations' => ['en' => $runtimeConfig['project']]] + get_option(self::OPTION_KEY));
        return true;
    }
};
$sync = static fn(string $method, ...$args) => elsewhere(static fn() => (new SettingsSync($config, new Client($config)))->$method(...$args));
$drain = static fn() => $sync('drainCacheInvalidationsInBackground', elsewhere(static fn() =>
    Client::configurationIdentityFor($config->getApiKey(), $config->getApiBaseUrl())));
$refresh = static fn() => $sync('refreshRuntimeConfig', null, null, true);

$key = static fn(string $text): string => sha1('de|en|' . $text);
$source = array_map(static fn($i) => "Neutraler Absatz $i.", range(0, 35));
$version = static fn(string $name): array => array_map(static fn($i) => "$name paragraph $i.", range(0, 35));
[$old, $a, $b] = [$version('Old'), $version('A'), $version('B')];
[$idA, $idB] = [hash('sha256', 'A'), hash('sha256', 'B')];
$offer = static function (string $id, array $texts) use ($source, $key, $idA, $idB): array {
    return ['open' => [$idA, $idB], 'copy' => ['version' => 1, 'id' => $id, 'generation' => 'generation-1', 'order' => range(0, 35), 'count' => 36,
        'members' => array_map(static fn($text, $value) => ['cacheKey' => $key($text), 'text' => $value], $source, $texts),
        'checksum' => TranslationEditions::checksum(array_map(static fn($text, $value) => [$key($text), $value], $source, $texts))]];
};
$switch = static function (int $event, array $texts, ?string $edition) use ($source, $key): array {
    $members = array_map(static fn($text, $value) => ['cacheKey' => $key($text), 'value' => $value], $source, $texts);
    $receipt = hash('sha256', "event $event");
    $parts = [];
    foreach (array_chunk($members, 16) as $index => $chunk) {
        $parts[] = hash('sha256', json_encode([(string) $event, '/en/article/', $receipt, 'generation-1', 36, $index,
            array_map(static fn($m) => [$m['cacheKey'], hash('sha256', $m['value'])], $chunk)], JSON_UNESCAPED_SLASHES));
    }
    return ['id' => (string) $event, 'targetLang' => 'en', 'cacheKey' => sha1('page'), 'urlPath' => '/en/article/',
        'block' => ['version' => 2, 'sourceLang' => 'de', 'receipt' => $receipt, 'generation' => 'generation-1', 'count' => 36,
            'members' => $members, 'parts' => $parts] + ($edition ? ['edition' => $edition] : [])];
};
$read = static fn(): array => elsewhere(static function () use ($source): array {
    $hits = (new TranslationCache())->getMany($source, 'de', 'en');
    return array_intersect_key(array_map(static fn($text) => $hits[$text] ?? null, $source), array_filter(array_map(static fn($text) => isset($hits[$text]), $source)));
});

/** Groups of other pages: none, some in the position itself, or 605 in separate options. */
$others = static function (int $count) use ($settings): void {
    if (!$count) return;
    $identity = Client::configurationIdentityFor($settings['api_key'], $settings['api_base_url']);
    $blocks = $pages = [];
    for ($i = 0; $i < $count; $i++) $blocks[sha1("other $i")] = base64_encode(str_repeat("Other $i. ", $count > 100 ? 90 : 1));
    if ($count > 100) {
        foreach ($blocks as $digest => $value) $pages[$digest[0]][$digest] = $value;
        foreach ($pages as $prefix => $items) {
            $json = json_encode($items, JSON_UNESCAPED_SLASHES);
            update_option("deepglot_group_{$prefix}_0_0", $json);
            $pages[$prefix] = ['slot' => 0, 'count' => 1, 'hash' => hash('sha256', $json)];
        }
        $blocks = ['pages' => $pages];
    }
    $record = ['identity' => $identity, 'cursor' => '1', 'blocks' => $blocks, 'blockEpoch' => 0, 'blockGeneration' => 'generation-1',
        'service' => TranslationBlocks::service(), 'blockReceipt' => hash('sha256', 'other'), 'fence' => []];
    update_option(CURSOR, $record);
    update_option(COPY, $record);
    update_option(Client::BLOCK_OWNER, $identity);
};

$from = $to = [];
$seen = false;
$largest = 0;
/** Never a mixture. Once the new edition was shown, every request shows all of it. */
$look = static function (string $when, bool $gaps = false) use ($read, &$from, &$to, &$seen, &$atWrite, &$db, &$largest): array {
    $hook = $atWrite;
    $atWrite = null;
    $shown = $read();
    $atWrite = $hook;
    $largest = max($largest, strlen($db[COPY] ?? ''));
    $new = $shown === $to || ($gaps && $shown && !array_diff_assoc($shown, $to));
    checkEarlier($new || !array_diff_assoc($shown, $from), "$when: mixed page");
    checkEarlier(!$seen || $new || ($gaps && !$shown), "$when: the edition that was shown is gone, now " . json_encode(array_slice($shown, 0, 2)));
    $seen = $seen || $new;
    return $shown;
};
$lose = static function (string $name, string $how) use (&$db): void {
    if ($how === 'lost') unset($db[$name]);
    elseif (isset($db[$name])) $db[$name] = substr($db[$name], 0, (int) (strlen($db[$name]) / 2));
};
/** One switch that ends before its write number $stop, or whose write number $stop is refused. */
$interrupt = static function (int $stop, string $how) use ($drain, &$db, &$atWrite, &$failing): ?string {
    $writes = 0;
    $at = null;
    $atWrite = static function (string $name) use (&$writes, &$at, &$failing, $stop, $how) {
        $failing = null;
        if ($name === 'deepglot_runtime_refresh_lock' || ++$writes !== $stop) return;
        $at = $name;
        if ($how === 'ended') throw new DomainException();
        $failing = $name;
    };
    try { $drain(); } catch (DomainException $error) {}
    $atWrite = $failing = null;
    unset($db['deepglot_runtime_refresh_lock']);
    return $at;
};
$prepare = static function (int $count, string $start) use (&$db, &$persistent, &$memory, &$feed, &$shared, &$from, &$to, $settings, $others, $offer, $switch, $drain, $source, $old, $a, $b, $idA, $idB): void {
    $db = $memory = $feed = $persistent = [];
    $shared = false;
    update_option(Options::OPTION_KEY, $settings);
    update_option('deepglot_chain_installation', UUID);
    $others($count);
    (new TranslationCache())->setMany(array_combine($source, $old), 'de', 'en');
    elsewhere(static fn() => TranslationEditions::accept($offer($idA, $a)));
    elsewhere(static fn() => TranslationEditions::accept($offer($idB, $b)));
    [$from, $to] = $start === 'edition' ? [$a, $b] : [$old, $a];
    if ($start !== 'single values') {
        $feed = [2 => $switch(2, $from, $start === 'edition' ? $idA : null)];
        $drain();
    }
    $feed[3] = $switch(3, $to, $start === 'edition' ? $idB : $idA);
};


$forget = static function () use (&$memory, &$persistent): void { $memory = $persistent = []; };
$second = ['nothing else' => null, 'selection' => ACTIVE, 'list' => 'deepglot_editions', 'copy A' => "deepglot_edition_$idA",
    'copy B' => "deepglot_edition_$idB", 'copy of the position' => COPY];
$correction = static fn(int $event): array => ['id' => (string) $event, 'targetLang' => 'en', 'cacheKey' => sha1('de|en|Another page'),
    'replacement' => ['sourceLang' => 'de', 'value' => "Correction $event.", 'paths' => []]];
/** Ends right before the switch becomes visible. The copy of the position already names it. */
$announce = static function (int $count, string $start) use ($prepare, $drain, $read, &$db, &$atWrite, &$from): void {
    $prepare($count, $start);
    $atWrite = static function (string $name) use (&$db) {
        if ($name === CURSOR && isset(unserialize($db[COPY])['selected'])) throw new DomainException();
    };
    try { $drain(); } catch (DomainException $error) {}
    $atWrite = null;
    unset($db['deepglot_runtime_refresh_lock']);
    checkEarlier(isset(unserialize($db[COPY])['selected'], unserialize($db[CURSOR])['switching'])
        && !isset(unserialize($db[CURSOR])['selected']) && $read() === $from, 'Fixture was not interrupted there');
};
$busy = static function (string $kind) use (&$runs, &$atRequest): void {
    $visitor = fopen((new ReflectionClass(TranslationBlocks::class))->getFileName(), 'rb');
    flock($visitor, LOCK_SH);
    $atRequest = static function () use ($visitor) { flock($visitor, LOCK_UN); };
    try { $runs[$kind](); } finally { $atRequest = null; fclose($visitor); }
};
$runs = ['poll' => static fn() => (new SettingsSync($config, new Client($config)))->refreshRuntimeConfig(null, null, true),
    'background run' => static fn() => (new SettingsSync($config, new Client($config)))->drainCacheInvalidationsInBackground(
        Client::configurationIdentityFor($config->getApiKey(), $config->getApiBaseUrl())),
    'repair' => static fn() => TranslationBlocks::repair(),
    // Until the service answers, another visitor's page is being stored: no repair, but a writer afterwards.
    'poll, lock busy' => static fn() => $busy('poll'), 'background run, lock busy' => static fn() => $busy('background run')];

// The reported case: a process has read the position, only then it is lost, and
// another request shows the new edition. Four new requests after the repair.
foreach (['single values', 'edition'] as $start) {
    foreach (['lost', 'damaged'] as $how) {
        $announce(33, $start);
        $shown = null;
        elsewhere(static function () use (&$shown, $lose, $read, $how) {
            checkEarlier(isset(get_option(CURSOR)['switching']), 'The position was not read');
            $lose(CURSOR, $how);
            $shown = $read();
            checkEarlier(isset(get_option(CURSOR)['switching']), 'The process has forgotten what it read');
            checkEarlier(TranslationBlocks::repair(), 'No repair');
        });
        checkEarlier($shown === $to, 'The loss did not show the new edition');
        checkEarlier((unserialize($db[CURSOR])['selected'] ?? null) === 3 && $db[CURSOR] === $db[COPY], "$start, position $how: an earlier state was restored");
        for ($i = 0; $i < 4; $i++) checkEarlier($read() === $to, "$start, position $how: request $i shows the old version again");
    }
}

// A process that began earlier has rendered a page. The loss occurs at each
// single read and before each write of it, and visitors look at once. Then one
// more record is lost, before or after the next repair.
$fired = [];
$cases = 0;
$disturb = static function (string $label, array $begin, array $history, callable $run, ?string $name, string $how, bool $gone, bool $late, bool $rendered = true)
    use (&$db, &$feed, &$persistent, &$shared, &$seen, &$atRead, &$atWrite, &$down, &$fired, &$cases, &$from, &$to, $forget, $look, $lose, $drain, $refresh, $read, $source): void {
    foreach (['read', 'write'] as $moment) {
        for ($number = 0; ; $number++) {
            // Number 0 is the same moment for both.
            if ($moment === 'write' && !$number) continue;
            $db = $begin;
            $forget();
            // The row is already lost, and the object cache forgets the position at this moment.
            if ($how === 'evicted') {
                $persistent[CURSOR] = $db[CURSOR];
                unset($db[CURSOR]);
            }
            $feed = $history;
            $seen = false;
            $count = 0;
            $at = null;
            $loss = static function (string $key) use (&$count, &$at, &$atRead, &$atWrite, &$persistent, $number, $name, $how, $gone, $late, $lose, $look, $label) {
                if (++$count < $number) return;
                $at = $key;
                $atRead = $atWrite = null;
                if ($how !== 'evicted') $lose(CURSOR, $how);
                if ($gone) unset($persistent[CURSOR]);
                $look("$label: visitor");
                if ($name && !$late) {
                    $lose($name, 'lost');
                    unset($persistent[$name]);
                    $look("$label: visitor after the second loss");
                }
            };
            elsewhere(static function () use ($run, $loss, $moment, $number, $source, $rendered, &$atRead, &$atWrite) {
                if ($rendered) (new TranslationCache())->getMany($source, 'de', 'en');
                if (!$number) $loss('start');
                elseif ($moment === 'read') $atRead = $loss;
                else $atWrite = $loss;
                $run();
                $atRead = $atWrite = null;
            });
            unset($db['deepglot_runtime_refresh_lock']);
            if ($at === null) break;
            $state = "$label, position $how at $moment $number ($at)";
            $fired[$moment][preg_replace('/_[a-f0-9]{40,}.*|_[a-f0-9]_\d_\d$/', '', $at)][$seen ? 'seen' : 'not seen'] = true;
            for ($i = 0; $i < 2; $i++) $look("$state, new request");
            if ($name && $late) {
                $lose($name, 'lost');
                unset($persistent[$name]);
                $look("$state, another loss");
            }
            $wasDown = $down;
            $down = true;
            $refresh();
            $look("$state, repaired");
            $down = false;
            // More than one run only if the feed has to start again.
            for ($i = 0; $i < 4 && ($i < 1 || $read() !== $to); $i++) {
                $drain();
                $look("$state, run $i");
            }
            checkEarlier($read() === (isset($feed[3]) || $seen ? $to : $from), "$state: standing still");
            $down = $wasDown;
            $cases++;
        }
        checkEarlier($number > 1, "$label: no $moment was disturbed");
    }
};
foreach ([33, 0, 605] as $count) {
    foreach ($count > 100 ? ['edition'] : ['single values', 'edition'] as $start) {
        $announce($count, $start);
        $begin = $db;
        $withdrawn = array_diff_key($feed, [3 => 1]);
        $feeds = ['the switch' => $feed, 'nothing' => $withdrawn, 'a correction elsewhere' => $withdrawn + [4 => $correction(4)]];
        foreach ($count === 33 ? $runs : ['background run' => $runs['background run']] as $kind => $run) {
            foreach ($kind === 'repair' ? ['nothing' => $withdrawn] : $feeds as $answer => $history) {
                // Large groups take long. The switch alone reads and writes everything.
                if ($count > 100 && $answer !== 'the switch') continue;
                foreach ($count === 33 ? $second : ['nothing else' => null] as $what => $name) {
                    // Every combination of one starting point, the reported loss for all.
                    if ($name && ($start === 'single values') !== (strpos($kind, 'poll') === 0)) continue;
                    // Without any position the feed starts again, and without the switch it ends with the old version.
                    if ($name === COPY && $answer === 'a correction elsewhere') continue;
                    foreach ($name ? [true, false] : [true] as $late) {
                        $shared = $down = false;
                        $label = "$count other groups, $start, $kind, service sends $answer, $what " . ($late ? 'later' : 'at once');
                        $disturb($label, $begin, $history, $run, $name, $late ? 'lost' : 'damaged', false, $late);
                    }
                }
                if ($count !== 33) continue;
                // The copy was already missing or damaged, for example right after an update of the plugin.
                foreach (['missing', 'damaged'] as $copy) {
                    if ($answer === 'a correction elsewhere') continue;
                    $db = $begin;
                    $lose(COPY, $copy === 'missing' ? 'lost' : 'damaged');
                    $disturb("$start, $kind, service sends $answer, copy $copy before", $db, $history, $run, null, 'lost', false, true);
                }
                // It has read nothing before, so the loss may be the first thing it notices.
                $disturb("$start, $kind, service sends $answer, no page rendered", $begin, $history, $run, ACTIVE, 'lost', false, true, false);
                $down = true;
                $disturb("$start, $kind, service down", $begin, $history, $run, null, 'lost', false, true);
                $down = false;
                // An object cache that still knows the position, and one that has lost it as well.
                $shared = true;
                foreach ([false, true] as $gone) {
                    $disturb("$start, $kind, service sends $answer, object cache " . ($gone ? 'empty' : 'intact'), $begin, $history, $run, null, 'lost', $gone, true);
                }
                $disturb("$start, $kind, service sends $answer, object cache", $begin, $history, $run, null, 'evicted', true, true);
                $shared = false;
            }
        }
    }
}
foreach ([CURSOR, COPY, ACTIVE] as $name) {
    checkEarlier(isset($fired['read'][$name]['seen'], $fired['write'][$name]['seen']), "$name: the new edition was never shown by a loss at this moment");
}
checkEarlier(isset($fired['read'][CURSOR]['not seen']), 'An intact object cache was never used');

// A persistent object cache decides, not what this request remembers of it.
foreach (['single values', 'edition'] as $start) {
    foreach (['known' => $from, 'gone' => $to, 'newer' => $to, 'newer, no copy' => $to] as $cache => $_) {
        $announce(33, $start);
        $shared = true;
        $forget();
        $expected = $cache === 'known' ? $from : $to;
        elsewhere(static function () use ($cache, $expected, $start, $drain, $read, &$db, &$persistent, &$memory) {
            get_option(CURSOR);
            if (strpos($cache, 'newer') === 0) {
                $drain();
                checkEarlier(unserialize($persistent[CURSOR])['cursor'] === '3' && unserialize($memory[CURSOR])['cursor'] !== '3', 'The cache is not newer');
            }
            unset($db[CURSOR]);
            if ($cache === 'gone') unset($persistent[CURSOR]);
            if ($cache === 'newer, no copy') unset($db[COPY], $persistent[COPY]);
            checkEarlier($read() === $expected, "$start, object cache $cache: fixture");
            checkEarlier(TranslationBlocks::repair() && isset($db[CURSOR]), "$start, object cache $cache: no repair");
        });
        checkEarlier($read() === $expected, "$start, object cache $cache: the repair changed the page");
        $forget();
        checkEarlier($read() === $expected, "$start, object cache $cache: the next request shows another version");
        $drain();
        $drain();
        checkEarlier($read() === $to, "$start, object cache $cache: standing still");
    }
}
$shared = false;

// The object cache contradicts itself. What it says is then no proof, with
// the copy the new edition decides, and without it nothing stands still.
foreach (['single values', 'edition'] as $start) {
    foreach ([true, false] as $copy) {
        $announce(33, $start);
        $shared = true;
        $forget();
        $persistent[CURSOR] = $db[CURSOR];
        $absent = [CURSOR];
        unset($db[CURSOR]);
        if (!$copy) unset($db[COPY]);
        elsewhere(static fn() => TranslationBlocks::repair());
        if ($copy) checkEarlier($read() === $to, "$start: a contradictory object cache restored the old version");
        for ($i = 0; $i < 4; $i++) $drain();
        checkEarlier($read() === $to, "$start, contradictory object cache: standing still");
        $shared = false;
    }
}

// The copy does not name the switch, or is damaged as well.
foreach (['single values', 'edition'] as $start) {
    foreach (['not named' => $from, 'missing' => $to, 'damaged' => $to] as $copy => $_) {
        foreach (['lost', 'damaged'] as $how) {
            $announce(33, $start);
            $expected = $copy === 'not named' ? $from : $to;
            if ($copy === 'not named') $db[COPY] = $db[CURSOR];
            else $lose(COPY, $copy === 'missing' ? 'lost' : 'damaged');
            checkEarlier($read() === $from, "$start, copy $copy: an intact position shows another version");
            elsewhere(static function () use ($lose, $how) {
                get_option(CURSOR);
                $lose(CURSOR, $how);
                TranslationBlocks::repair();
            });
            checkEarlier($read() === $expected, "$start, copy $copy, position $how: another version after the repair");
            for ($i = 0; $i < 4; $i++) {
                $drain();
                checkEarlier(in_array($read(), [$expected, $to], true), "$start, copy $copy, position $how, run $i: an older version");
            }
            checkEarlier($read() === $to, "$start, copy $copy, position $how: standing still");
        }
    }
}

// Nothing was left of the position. The first event afterwards ends or is
// refused at any write, also between the copy and the still empty position.
$stops = [];
foreach (['lost', 'damaged'] as $how) {
    foreach (['ended', 'refused'] as $end) {
        for ($stop = 1, $at = ''; $at !== null; $stop++) {
            $prepare(33, 'edition');
            $feed = [4 => $correction(4)];
            $lose(CURSOR, $how);
            unset($db[COPY]);
            $at = $interrupt($stop, $end);
            $stops[(string) $at] = true;
            $feed[6] = ['id' => '6'] + $switch(6, $to, $idB);
            for ($i = 0; $i < 6; $i++) $drain();
            checkEarlier($read() === $to, "Position $how, no copy, first event $end at write $stop ($at): standing still");
        }
    }
}
checkEarlier(isset($stops[CURSOR], $stops[COPY]), 'The first event was not interrupted there');

echo "EarlierProcessTest: OK ($cases disturbed processes)\n";
