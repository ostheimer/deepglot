<?php
/** Issue #503: after an interrupted switch, losing the position and one more record never takes a seen edition back. */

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

final class LossDb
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
$wpdb = new LossDb();
$db = $memory = $feed = $asked = [];
$atRead = $atWrite = $atRequest = $failing = null;
// With a shared object cache all requests remember the same values.
$shared = $down = false;
$serviceGeneration = 'generation-1';

function get_site_url() { return 'https://example.invalid'; }
function maybe_serialize($value) { return is_array($value) ? serialize($value) : $value; }
function maybe_unserialize($value) { return is_string($value) && preg_match('/^a:\d+:.*[;}]$/s', $value) ? @unserialize($value) : $value; }
function get_option($key, $default = false)
{
    if (!array_key_exists($key, $GLOBALS['memory'])) {
        if ($callback = $GLOBALS['atRead']) $callback($key);
        $GLOBALS['memory'][$key] = $GLOBALS['db'][$key] ?? null;
    }
    return $GLOBALS['memory'][$key] === null ? $default : maybe_unserialize($GLOBALS['memory'][$key]);
}
function update_option($key, $value, $autoload = null)
{
    $old = get_option($key, null);
    if ($old === $value || ($old !== null && !isset($GLOBALS['db'][$key]))) return false;
    if ($callback = $GLOBALS['atWrite']) $callback($key);
    if ($GLOBALS['failing'] === $key) return false;
    $GLOBALS['db'][$key] = $GLOBALS['memory'][$key] = maybe_serialize($value);
    return true;
}
function add_option($key, $value, $deprecated = '', $autoload = null)
{
    return get_option($key, null) !== null || isset($GLOBALS['db'][$key]) ? false : update_option($key, $value);
}
function delete_option($key)
{
    if (!isset($GLOBALS['db'][$key])) return false;
    if ($GLOBALS['failing'] === 'edits' && preg_match('/_edit_\d+$/', $key)) {
        // Like WordPress: a refused deletion is still remembered as missing.
        $GLOBALS['memory'][$key] = null;
        return false;
    }
    if ($callback = $GLOBALS['atWrite']) $callback($key);
    unset($GLOBALS['db'][$key], $GLOBALS['memory'][$key]);
    return true;
}
function wp_using_ext_object_cache() { return $GLOBALS['shared']; }
function wp_cache_get($key, $group, $force = false)
{
    return $key === 'notoptions' ? array_fill_keys(array_keys($GLOBALS['memory'], null, true), true) : ($GLOBALS['memory'][$key] ?? false);
}
function wp_cache_set($key, $value, $group)
{
    foreach ($GLOBALS['memory'] as $name => $known) if ($known === null && !isset($value[$name])) unset($GLOBALS['memory'][$name]);
}
function wp_cache_delete($key, $group) { if (($GLOBALS['memory'][$key] ?? null) !== null) unset($GLOBALS['memory'][$key]); }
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
function checkLoss($ok, $message) { if (!$ok) throw new RuntimeException($message); }

function elsewhere(callable $run)
{
    if ($GLOBALS['shared']) return $run();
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
    checkLoss($new || !array_diff_assoc($shown, $from), "$when: mixed page");
    checkLoss(!$seen || $new || ($gaps && !$shown), "$when: the edition that was shown is gone, now " . json_encode(array_slice($shown, 0, 2)));
    $seen = $seen || $new;
    return $shown;
};
$watch = static function (string $when, callable $run, bool $gaps = false) use ($look, &$atWrite): void {
    $atWrite = static function (string $name) use ($look, $when, $gaps) { $look("$when, before writing $name", $gaps); };
    try { $run(); } finally { $atWrite = null; }
    $look("$when, afterwards", $gaps);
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
$prepare = static function (int $count, string $start) use (&$db, &$memory, &$feed, &$shared, &$from, &$to, $settings, $others, $offer, $switch, $drain, $source, $old, $a, $b, $idA, $idB): void {
    $db = $memory = $feed = [];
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

$second = ['nothing else' => null, 'selection' => ACTIVE, 'list' => 'deepglot_editions', 'copy A' => "deepglot_edition_$idA",
    'copy B' => "deepglot_edition_$idB", 'copy of the position' => COPY];
$cases = 0;
foreach ([0, 33, 605] as $count) {
    // Large groups take long. Two starting points and an ending process are enough there.
    foreach ($count > 100 ? ['single values', 'edition'] : ['single values', 'group', 'edition'] as $start) {
        $prepare($count, $start);
        $begin = $db;
        $history = $feed;
        checkLoss($read() === $from, "Fixture failed: $count, $start");
        $states = [];
        foreach ($count > 100 ? ['ended'] : ['ended', 'refused'] as $how) {
            for ($stop = 0, $at = ''; $at !== null; $stop++) {
                $memory = [];
                $db = $begin;
                $feed = $history;
                // Number 0: both editions are only stored and the event has not arrived.
                $at = $stop ? $interrupt($stop, $how) : '';
                // The 16 options of large groups are not used before the switch. One of them is enough.
                if ($count > 100 && strpos((string) $at, 'deepglot_group_') === 0 && strpos($at, 'deepglot_group_0') !== 0) continue;
                $kept = $db;
                $label = "$count other groups, $start, " . ($at === null ? 'finished' : "$how at write $stop ($at)");
                $seen = false;
                $shown = $look($label);
                checkLoss($shown === $from || $shown === $to, "$label: incomplete");
                checkLoss($at !== null || $seen, "$label: not switched");
                $atOnce = $seen;
                // A refused write often leaves the state of an earlier case.
                $state = md5(serialize([$kept, $seen]));
                if (isset($states[$state])) continue;
                $states[$state] = true;
                foreach ($second as $what => $name) {
                    // Lost and damaged alternate, so that all of them occur in a reasonable time.
                    foreach ([intdiv($stop, 2) % 2 && $name ? 'damaged' : 'lost'] as $damage) {
                        foreach ($name && $count < 100 ? [true, false] : [true] as $positionFirst) {
                            foreach ([$stop % 2 ? 'lost' : 'damaged'] as $positionDamage) {
                                $db = $kept;
                                $memory = [];
                                $seen = $atOnce;
                                $state = "$label; position $positionDamage" . ($name ? ", $what $damage" : '');
                                if (!$positionFirst) {
                                    $lose($name, $damage);
                                    $look("$state, $what first");
                                }
                                $lose(CURSOR, $positionDamage);
                                $look("$state, position");
                                if ($positionFirst && $name) {
                                    $lose($name, $damage);
                                    $look($state);
                                }
                                checkLoss($stop || !$seen, "$state: an edition that was never selected is shown");
                                $down = true;
                                $watch("$state, repaired", $positionFirst ? $refresh : $drain);
                                checkLoss($stop || !$seen, "$state, repaired: an edition that was never selected is shown");
                                $down = false;
                                $watch("$state, first run", $drain);
                                for ($i = 0; $i < 2; $i++) $drain();
                                checkLoss($read() === $to, "$state: standing still");
                                $cases++;
                            }
                        }
                    }
                }
            }
            checkLoss($stop > 8, "$count, $start: fixture did not stop");
        }
    }
}

// The two reported losses in detail: the process ends right after the
// selection was stored, and right after the position was announced.
foreach ([ACTIVE => false, COPY => true] as $after => $visible) {
    foreach (['selection' => ACTIVE, 'copy A' => "deepglot_edition_$idA"] as $what => $name) {
        $prepare(33, 'single values');
        $stored = false;
        $atWrite = static function (string $key) use (&$db, &$stored, $after) {
            if ($stored) throw new DomainException();
            $stored = $key === $after && ($after === ACTIVE || isset($db[ACTIVE]));
        };
        try { $drain(); } catch (DomainException $error) {}
        $atWrite = null;
        unset($db['deepglot_runtime_refresh_lock']);
        checkLoss($read() === $old && isset(unserialize($db[CURSOR])['switching']), 'An intact position shows the new edition too early');
        unset($db[CURSOR]);
        checkLoss($read() === ($visible ? $a : $old), 'The page is not complete after the loss of the position');
        unset($db[$name]);
        checkLoss($read() === ($visible ? $a : $old), "Position and $what lost: another version");
    }
}

// The position is lost and a request renders A. At each single read of this
// request, another one repairs the position and switches to B, which ends right
// before the announcement, right before B becomes visible, or not at all.
$reads = [];
foreach (['nothing else' => null, 'selection' => ACTIVE, 'copy A' => "deepglot_edition_$idA", 'copy of the position' => COPY] as $what => $name) {
    foreach (['announcement' => COPY, 'visible' => CURSOR, 'finished' => null] as $end => $before) {
        for ($number = 1; ; $number++) {
            $prepare(33, 'edition');
            // Old single values are back, so that a gap would show them.
            elsewhere(static fn() => (new TranslationCache())->setMany(array_combine($source, $old), 'de', 'en'));
            unset($db[CURSOR]);
            if ($name) unset($db[$name]);
            checkLoss($read() === $a, "$what lost: fixture");
            $count = 0;
            $fired = $ended = null;
            $atRead = static function (string $key) use (&$count, &$fired, &$ended, &$atRead, &$atWrite, &$db, $number, $before, $drain) {
                if (++$count !== $number) return;
                $fired = $key;
                $atRead = null;
                $atWrite = static function (string $key) use (&$db, &$ended, $before) {
                    if ($key === $before && strpos($db[ACTIVE] ?? '', '"before"') !== false) throw new DomainException($ended = $key);
                };
                // The feed may start again if nothing is left of the position.
                try { for ($i = 0; $i < 2; $i++) $drain(); } catch (DomainException $error) {}
                $atWrite = null;
                unset($db['deepglot_runtime_refresh_lock']);
            };
            $page = $read();
            $atRead = null;
            if ($fired === null) break;
            $label = "$what lost, switch at read $number ($fired), end: $end";
            checkLoss($ended === $before, "$label: the switch did not end there");
            $reads[$what][preg_replace('/_[a-f0-9]{40,}.*/', '', $fired)] = true;
            checkLoss($page === $a || (!$before && $page === $b), "$label: the running request shows " . json_encode(array_slice($page, 0, 2)));
            $next = $read();
            checkLoss($next === ($before ? $a : $b), "$label: the next request shows " . json_encode(array_slice($next, 0, 2)));
            for ($i = 0; $i < 3; $i++) $drain();
            checkLoss($read() === $b, "$label: standing still");
        }
        checkLoss($number > 5, "$what lost: the fixture was never triggered");
    }
}
foreach ($reads as $what => $names) {
    checkLoss(isset($names[CURSOR], $names[COPY]), "$what lost: position and its copy were not read");
}
checkLoss(isset($reads['nothing else'][ACTIVE], $reads['copy of the position']['deepglot_edition'],
    $reads['copy of the position']['_transient_dgv1']), 'Selection, edition and single value were not read: ' . json_encode($reads));

// The switch to B was interrupted once B had been announced, then position and
// copy are lost, so that visitors see B. While another request renders B, the
// feed starts again: neither this request nor a later one shows A.
$announce = static function (int $visible) use (&$db, &$atWrite, $prepare, $drain): void {
    $prepare(33, 'edition');
    $announced = 0;
    $atWrite = static function (string $key) use (&$db, &$announced, $visible) {
        if ($announced > $visible) throw new DomainException();
        if ($announced || ($key === COPY && strpos($db[ACTIVE], '"before"') !== false)) $announced++;
    };
    try { $drain(); } catch (DomainException $error) {}
    $atWrite = null;
    unset($db['deepglot_runtime_refresh_lock']);
    checkLoss(strpos($db[ACTIVE], '"before"') !== false && isset(unserialize($db[COPY])['selected'])
        && isset(unserialize($db[CURSOR])['selected']) === (bool) $visible, 'Fixture was not interrupted there');
};
foreach ([0, 1] as $visible) {
    for ($number = 1; ; $number++) {
        $announce($visible);
        unset($db[CURSOR], $db[COPY]);
        checkLoss($read() === $b, 'B is not shown after the loss');
        $count = 0;
        $fired = null;
        $atRead = static function (string $key) use (&$count, &$fired, &$atRead, $number, $drain) {
            if (++$count !== $number) return;
            $fired = $key;
            $atRead = null;
            $drain();
        };
        $page = $read();
        $atRead = null;
        if ($fired === null) break;
        checkLoss($page === $b, "Repair at read $number ($fired): the running request shows " . json_encode(array_slice($page, 0, 2)));
        checkLoss($read() === $b, "Repair at read $number ($fired): the next request differs");
    }
    checkLoss($number > 5, 'The fixture was never triggered');
}

// A new key without a successful poll: answers of the service are still remembered.
$prepare(33, 'edition');
$feed = [];
elsewhere(static fn() => update_option(Options::OPTION_KEY, ['api_key' => 'renewed', 'target_language_generations' => []] + $settings));
checkLoss($read() === [], 'A new key shows the edition before its first poll');
elsewhere(static fn() => (new TranslationCache())->setMany(array_combine($source, $a), 'de', 'en'));
checkLoss($read() === $a, 'Every request asks the service again after a new key');

// A page tells the service which version it shows. Both come from the same source.
$rendered = new ReflectionMethod(Client::class, 'renderedVersion');
if (PHP_VERSION_ID < 80100) $rendered->setAccessible(true);
$told = static fn(): string => elsewhere(static fn() => $rendered->invoke(new Client($config),
    Client::configurationIdentityFor($config->getApiKey(), $config->getApiBaseUrl()))['X-Deepglot-Cursor']);
foreach ([0, 1] as $visible) {
    $announce($visible);
    $kept = $db;
    checkLoss([$read(), $told()] === ($visible ? [$b, '3'] : [$a, '2']), 'Intact position: page and service differ');
    foreach ([[CURSOR], [CURSOR, ACTIVE], [CURSOR, COPY], [CURSOR, "deepglot_edition_$idB"]] as $names) {
        $db = array_diff_key($kept, array_flip($names));
        checkLoss([$read(), $told()] === [$b, '3'], implode(' and ', $names) . ' lost: the page tells the service ' . $told());
        $down = true;
        $refresh();
        $down = false;
        checkLoss([$read(), $told()] === [$b, '3'], implode(' and ', $names) . ' lost, repaired: the page tells the service ' . $told());
    }
}

// One correction is confirmed, the next one is interrupted and the position is
// lost. A late answer of a provider must not replace the confirmed one.
$single = static fn(int $event, int $i): array => ['id' => (string) $event, 'targetLang' => 'en', 'cacheKey' => $key($source[$i]),
    'replacement' => ['sourceLang' => 'de', 'value' => "Correction $event.", 'paths' => []]];
for ($stop = 1, $at = ''; $at !== null; $stop++) {
    $prepare(33, 'edition');
    $feed = [3 => $single(3, 6)];
    $drain();
    checkLoss($read()[6] === 'Correction 3.', 'Correction not visible');
    $feed[4] = $single(4, 7);
    $at = $interrupt($stop, 'ended');
    unset($db[CURSOR]);
    elsewhere(static fn() => (new TranslationCache())->setMany([$source[6] => $old[6]], 'de', 'en'));
    checkLoss(($read()[6] ?? '') === 'Correction 3.', "Correction ended at write $stop ($at): a late answer replaced the confirmed one");
}

// Position and one of the separate options of a large group are lost, then late answers arrive.
$prepare(605, 'single values');
$drain();
checkLoss($read() === $a, 'Large fixture failed');
unset($db[CURSOR]);
$prefix = $key($source[0])[0];
$slot = unserialize($db[COPY])['blocks']['pages'][$prefix]['slot'];
unset($db["deepglot_group_{$prefix}_{$slot}_0"]);
checkLoss($read() === $a, 'Group part lost: A is gone');
elsewhere(static fn() => (new TranslationCache())->setMany(array_combine($source, $old), 'de', 'en'));
checkLoss($read() === $a, 'Group part lost: late answers replaced A');

// A shared object cache still knows the position: visitors see the old version,
// so the new one does not count as seen and is not brought up by any loss.
foreach (['single values', 'group', 'edition'] as $start) {
    foreach ($second as $what => $name) {
        for ($stop = 1, $at = ''; $at !== null; $stop++) {
            $prepare(33, $start);
            $shared = true;
            $memory = [];
            $at = $interrupt($stop, 'ended');
            $label = "object cache, $start, ended at write $stop ($at), $what lost";
            $before = $read();
            $seen = false;
            $look($label);
            get_option(CURSOR);
            unset($db[CURSOR]);
            if ($name) unset($db[$name], $memory[$name]);
            checkLoss($look("$label, lost") === $before, "$label: the page changed");
            $down = true;
            $refresh();
            checkLoss($look("$label, repaired") === $before, "$label: the repair changed the page");
            $down = false;
            for ($i = 0; $i < 2; $i++) $watch("$label, run $i", $drain);
            checkLoss($read() === $to, "$label: standing still");
        }
    }
}
$shared = false;

// A new key for the same project between the interruption and the losses. A
// group may be missing until the first poll, but nothing older appears.
foreach (['single values', 'group', 'edition'] as $start) {
    foreach ($second as $what => $name) {
        for ($stop = 1, $at = ''; $at !== null; $stop++) {
            $prepare(33, $start);
            $at = $interrupt($stop, 'ended');
            $label = "new key, $start, ended at write $stop ($at), $what lost";
            $seen = false;
            $look($label);
            elsewhere(static fn() => update_option(Options::OPTION_KEY, ['api_key' => 'renewed', 'target_language_generations' => []] + $settings));
            unset($db[CURSOR]);
            $look("$label, position", true);
            if ($name) unset($db[$name]);
            $look($label, true);
            for ($i = 0; $i < 2; $i++) $watch("$label, poll $i", $refresh, true);
            for ($i = 0; $i < 3; $i++) $watch("$label, run $i", $drain, true);
            checkLoss($read() === $to, "$label: standing still");
        }
    }
}

// The copy of the position is only used for the same site, language generation and project.
$prepare(33, 'edition');
unset($db[CURSOR], $db[ACTIVE]);
checkLoss($read() === $a, 'Finished switch: edition gone');
$kept = $db;
$db[COPY] = serialize(['site' => TranslationEditions::site() . 'x'] + unserialize($db[COPY]));
checkLoss($read() === [], 'The copy of the position of another site is shown');
foreach (['other generation' => ['target_language_generations' => ['en' => 'generation-2']],
    'other project' => ['api_key' => 'other', 'target_language_generations' => ['en' => 'generation-2']],
    'other project, not polled yet' => ['api_key' => 'other', 'target_language_generations' => []]] as $label => $changed) {
    $db = $kept;
    elsewhere(static fn() => update_option(Options::OPTION_KEY, $changed + $settings));
    checkLoss($read() === [], "$label: the copy of the position is shown");
}
$feed = [];
$serviceGeneration = 'generation-2';
$refresh();
for ($i = 0; $i < 2; $i++) $drain();
checkLoss($read() === [], 'Another project shows the texts of the previous one after its first polls');

echo "AnnouncedSwitchTest: OK ($cases losses; copy of the position at most " . round($largest / 1024) . " KB)\n";
