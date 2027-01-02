<?php
/** Issue #491: a lost or damaged feed position recovers by itself, without showing an older text. */

use Deepglot\Api\Client;
use Deepglot\Config\Options;
use Deepglot\Support\TranslationBlocks;
use Deepglot\Support\WriterLock;
use Deepglot\Support\TranslationCache;
use Deepglot\Support\TranslationEditions;
use Deepglot\Sync\SettingsSync;

require_once __DIR__ . '/../includes/Autoloader.php';
(new Deepglot\Autoloader(__DIR__ . '/../includes'))->register();

define('DAY_IN_SECONDS', 86400);
const CURSOR = 'deepglot_url_cache_invalidation_cursor';
const COPY = 'deepglot_cache_position_copy';
const UUID = '00000000-0000-4000-8000-000000000001';

final class RecoveryDb
{
    use DeepglotInsertStatements;
    public $options = 'test_options';
    public $last_error = '';
    /** Like WordPress: an empty value looks like a missing row. */
    public function get_var($key) { return ($GLOBALS['db'][$key] ?? '') === '' ? null : $GLOBALS['db'][$key]; }
    public function get_row($key) { return isset($GLOBALS['db'][$key]) ? (object) ['option_value' => $GLOBALS['db'][$key]] : null; }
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
$wpdb = new RecoveryDb();
$db = $memory = $feed = $asked = [];
$atWrite = $atRequest = $failing = null;
// With a shared object cache all requests remember the same values.
$shared = $down = false;
$serviceGeneration = 'generation-1';

function get_site_url() { return 'https://example.invalid'; }
function maybe_serialize($value) { return is_array($value) ? serialize($value) : $value; }
function maybe_unserialize($value) { return is_string($value) && preg_match('/^a:\d+:.*[;}]$/s', $value) ? @unserialize($value) : $value; }
function get_option($key, $default = false)
{
    if (!array_key_exists($key, $GLOBALS['memory'])) $GLOBALS['memory'][$key] = $GLOBALS['db'][$key] ?? null;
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
function apply_filters($hook, $value) {
    return $hook === 'deepglot_writer_lock_file' && !empty($GLOBALS['lockFile']) ? $GLOBALS['lockFile'] : $value;
}
/** Grants the probe of the folder and refuses the lock itself. */
final class RefusedLockFile
{
    public $context;
    private bool $probe = false;
    public function stream_open($path): bool { $this->probe = str_ends_with($path, '-probe'); return true; }
    public function stream_lock($operation): bool { return $this->probe; }
    public function stream_close(): void {}
    public function url_stat() { return ['mode' => 0100644]; }
}
stream_wrapper_register('refused', RefusedLockFile::class);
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
function checkRecovery($ok, $message) { if (!$ok) throw new RuntimeException($message); }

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
$identityOf = static fn(string $key): string => Client::configurationIdentityFor($key, $config->getApiBaseUrl());
$drain = static function () use ($config, $identityOf): void {
    $GLOBALS['scheduled'] = false;
    elsewhere(static fn() => (new SettingsSync($config, new Client($config)))->drainCacheInvalidationsInBackground($identityOf($config->getApiKey())));
};
$refresh = static fn() => elsewhere(static fn() => (new SettingsSync($config, new Client($config)))->refreshRuntimeConfig(null, null, true));

$key = static fn(string $text): string => sha1('de|en|' . $text);
$pages = ['/en/single/' => ['Einzeln'], '/en/group/' => ['G1', 'G2'], '/en/edition/' => ['E1', 'E2']];
$single = static fn(int $event, string $text): array => ['id' => (string) $event, 'targetLang' => 'en', 'cacheKey' => $key($text),
    'replacement' => ['sourceLang' => 'de', 'value' => "$event $text", 'paths' => []]];
$group = static function (int $event, string $path, ?string $edition = null) use ($pages, $key): array {
    $members = array_map(static fn($text) => ['cacheKey' => $key($text), 'value' => "$event $text"], $pages[$path]);
    $receipt = hash('sha256', "event $event");
    $part = hash('sha256', json_encode([(string) $event, $path, $receipt, 'generation-1', count($members), 0,
        array_map(static fn($m) => [$m['cacheKey'], hash('sha256', $m['value'])], $members)], JSON_UNESCAPED_SLASHES));
    return ['id' => (string) $event, 'targetLang' => 'en', 'cacheKey' => sha1('page'), 'urlPath' => $path,
        'block' => ['version' => 2, 'sourceLang' => 'de', 'receipt' => $receipt, 'generation' => 'generation-1',
            'count' => count($members), 'members' => $members, 'parts' => [$part]] + ($edition ? ['edition' => $edition] : [])];
};
$offer = static function (string $id, int $event) use ($pages, $key): array {
    $texts = $pages['/en/edition/'];
    return ['open' => [$id], 'copy' => ['version' => 1, 'id' => $id, 'path' => '/en/edition/', 'generation' => 'generation-1',
        'order' => [0, 1], 'count' => 2, 'members' => array_map(static fn($text) => ['cacheKey' => $key($text), 'text' => "$event $text"], $texts),
        'checksum' => TranslationEditions::checksum(array_map(static fn($text) => [$key($text), "$event $text"], $texts))]];
};
$read = static function () use ($pages): array {
    $shown = [];
    foreach ($pages as $texts) $shown += elsewhere(static fn() => (new TranslationCache())->getMany($texts, 'de', 'en'));
    return $shown;
};
/** A text may be missing for a moment, but never older than the one shown before. */
$latest = [];
$look = static function (string $when) use ($read, &$latest, &$atWrite): array {
    $hook = $atWrite;
    $atWrite = null;
    $shown = $read();
    $atWrite = $hook;
    foreach ($shown as $text => $value) {
        checkRecovery((int) $value >= ($latest[$text] ?? 0), "$when: '$value' after event " . ($latest[$text] ?? 0));
        $latest[$text] = (int) $value;
    }
    return $shown;
};
$watch = static function (string $when, callable $run) use ($look, &$atWrite): void {
    $atWrite = static function (string $name) use ($look, $when) { $look("$when, before writing $name"); };
    try { $run(); } finally { $atWrite = null; }
    $look("$when, afterwards");
};
$expect = static function (array $events) use ($pages): array {
    $values = [];
    foreach (array_merge(...array_values($pages)) as $text) $values[$text] = "$events[$text] $text";
    return $values;
};

// Every text already has an older version that a replay would show again.
$history = [1 => $single(1, 'Einzeln'), 2 => $group(2, '/en/group/'), 3 => $group(3, '/en/edition/', hash('sha256', 'A')),
    4 => $group(4, '/en/group/'), 5 => $single(5, 'Einzeln')];
$start = ['Einzeln' => 5, 'G1' => 4, 'G2' => 4, 'E1' => 3, 'E2' => 3];
$feed = $history;
update_option(Options::OPTION_KEY, $settings);
update_option('deepglot_chain_installation', UUID);
$memory = [];
elsewhere(static fn() => TranslationEditions::accept($offer(hash('sha256', 'A'), 3)));
for ($i = 0; $i < 3; $i++) $drain();
checkRecovery($read() === $expect($start), 'Fixture failed: ' . json_encode($read()));
$begin = $db;
$position = unserialize($db[CURSOR]);
checkRecovery($position['cursor'] === '5' && unserialize($db[COPY]) === $position, 'No complete copy of the position');

$cases = 0;
$damages = [
    'row lost' => static function () use (&$db) { unset($db[CURSOR]); },
    'row truncated' => static function () use (&$db) { $db[CURSOR] = substr($db[CURSOR], 0, -40); },
    'row unreadable, ending like a complete one' => static function () use (&$db) { $db[CURSOR] = substr($db[CURSOR], 0, 60) . ';}'; },
    'row empty' => static function () use (&$db) { $db[CURSOR] = ''; },
];
// Without and with a shared object cache that still knows the position, also
// if the copy does not exist there, and one that knows an earlier state.
foreach (['no object cache', 'object cache', 'object cache, no copy', 'outdated object cache'] as $kind) {
    foreach ($damages + ['nothing damaged' => static function () {}] as $damage => $break) {
        foreach (['poll', 'background run'] as $first) {
            $db = $begin;
            $memory = $latest = [];
            $feed = $history;
            $shared = $kind !== 'no object cache';
            $label = "$kind, $damage, $first";
            if ($kind === 'outdated object cache') $memory[CURSOR] = serialize(['cursor' => '4'] + $position);
            elseif ($shared) get_option(CURSOR);
            if ($kind === 'object cache, no copy') unset($db[COPY]);
            $break();
            $look($label);
            $asked = [];
            $feed += [6 => $single(6, 'Einzeln'), 7 => $single(7, 'G1')];
            if ($first === 'poll') $watch($label, $refresh);
            for ($i = 0; $i < 2; $i++) $watch("$label, run $i", $drain);
            checkRecovery($read() === $expect(['Einzeln' => 6, 'G1' => 7] + $start), "$label: correction not visible " . json_encode($read()));
            checkRecovery(min($asked) >= 4, "$label: feed replayed");
            $memory = [];
            checkRecovery($read() === $expect(['Einzeln' => 6, 'G1' => 7] + $start) && unserialize($db[CURSOR])['cursor'] === '7'
                && $db[COPY] === $db[CURSOR], "$label: position not stored");
            $cases++;
        }
    }
}
$shared = false;

// The process ends before any single write of an event, then the row is lost or damaged.
$next = ['edition' => [$group(6, '/en/edition/', hash('sha256', 'B')), ['E1' => 6, 'E2' => 6]],
    'group' => [$group(6, '/en/group/'), ['G1' => 6, 'G2' => 6]],
    'text of a group' => [$single(6, 'G1'), ['G1' => 6]], 'text of a group, large groups' => [$single(6, 'G1'), ['G1' => 6]],
    'single text' => [$single(6, 'Einzeln'), ['Einzeln' => 6]]];
// More than 512 KB of other groups, so that all groups are stored in separate options.
$db = $begin;
$memory = $large = [];
$record = $position;
for ($i = 0; $i < 605; $i++) $record['blocks'][sha1("other $i")] = base64_encode(str_repeat("Other $i. ", 90));
foreach ($record['blocks'] as $digest => $value) $large[$digest[0]][$digest] = $value;
foreach ($large as $prefix => $items) {
    $json = json_encode($items, JSON_UNESCAPED_SLASHES);
    update_option("deepglot_group_{$prefix}_0_0", $json);
    $large[$prefix] = ['slot' => 0, 'count' => 1, 'hash' => hash('sha256', $json)];
}
$record['blocks'] = ['pages' => $large];
$db[CURSOR] = $db[COPY] = serialize($record);
$memory = [];
checkRecovery($read() === $expect($start), 'Large fixture failed');
$beginLarge = $db;
foreach ($next as $kind => [$event, $changes]) {
    foreach ($damages as $damage => $break) {
        for ($stop = 1; ; $stop++) {
            $db = strpos($kind, 'large') ? $beginLarge : $begin;
            $memory = $latest = [];
            $feed = $history;
            elsewhere(static fn() => TranslationEditions::accept($offer(hash('sha256', 'B'), 6)));
            $feed[6] = $event;
            $writes = 0;
            $ended = false;
            $atWrite = static function (string $name) use (&$writes, &$ended, $stop) {
                if ($name !== 'deepglot_runtime_refresh_lock' && ++$writes === $stop) throw new DomainException($ended = $name);
            };
            try { $drain(); } catch (DomainException $error) {}
            $atWrite = null;
            unset($db['deepglot_runtime_refresh_lock']);
            $label = "$kind, " . ($ended ? "ended before write $stop ($ended)" : 'finished') . ", $damage";
            $look($label);
            if (!isset($db[CURSOR])) throw new RuntimeException("$label: fixture");
            $break();
            $look("$label, damaged");
            $asked = [];
            $feed[7] = $single(7, 'G2');
            for ($i = 0; $i < 2; $i++) $watch("$label, run $i", $drain);
            checkRecovery($read() === $expect(['G2' => 7] + $changes + $start), "$label: not recovered " . json_encode($read()));
            checkRecovery(min($asked) >= 5, "$label: feed replayed");
            $cases++;
            if (!$ended) break;
        }
        checkRecovery($stop > 3, 'Fixture did not stop');
    }
}

// A running writer is not disturbed. The next run repairs the row.
foreach ($damages as $damage => $break) {
    $db = $begin;
    $memory = $latest = [];
    $feed = $history + [6 => $single(6, 'Einzeln')];
    $break();
    $broken = $db;
    $other = fopen((new ReflectionClass(TranslationBlocks::class))->getFileName(), 'rb');
    flock($other, LOCK_EX);
    $drain();
    checkRecovery($db === $broken && $scheduled, "$damage: a running writer was disturbed, or no new run is planned");
    fclose($other);
    $drain();
    checkRecovery($read() === $expect(['Einzeln' => 6] + $start), "$damage: not repaired after the other writer");
    // Another writer without this lock, for example on a second server, was faster.
    $db = $broken;
    $memory = [];
    $theirs = serialize(['cursor' => '9'] + $position);
    $atWrite = static function (string $name) use (&$db, &$atWrite, $theirs) {
        if ($name !== CURSOR) return;
        $atWrite = null;
        $db[CURSOR] = $theirs;
    };
    elsewhere(static fn() => TranslationBlocks::repair());
    $atWrite = null;
    checkRecovery($db[CURSOR] === $theirs, "$damage: another writer was overwritten");
}

// A lock that is refused for good, with an intact and with a lost position:
// nothing moves, that is noted, and it resumes once the lock is granted.
foreach (['intact' => null] + $damages as $damage => $break) {
    $db = $begin;
    $memory = $latest = [];
    $feed = $history + [6 => $single(6, 'Einzeln')];
    if ($break) $break();
    $broken = $db;
    $lockFile = 'refused://lock';
    $scheduled = false;
    $drain();
    $noted = $db[WriterLock::FAILING] ?? null;
    unset($db[WriterLock::FAILING]);
    checkRecovery($noted !== null && $db === $broken && $scheduled, "$damage: a refused lock must be noted and change nothing");
    $lockFile = null;
    $db[WriterLock::FAILING] = $noted;
    $drain();
    checkRecovery($read() === $expect(['Einzeln' => 6] + $start) && !isset($db[WriterLock::FAILING]), "$damage: no progress once the lock is granted");
}

// The repair fails, but the service would answer: the feed is never read from
// the start instead. A visitor whose page is being stored holds the lock only
// until the request, or the database refuses the write.
foreach ([false, true] as $shared) {
    foreach ($damages as $damage => $break) {
        foreach (['lock', 'write'] as $obstacle) {
            foreach (['poll' => $refresh, 'background run' => $drain] as $first => $run) {
                $db = $begin;
                $memory = $latest = $asked = [];
                $feed = $history + [6 => $single(6, 'Einzeln')];
                $label = "$damage, $first, no repair because of the $obstacle" . ($shared ? ', object cache' : '');
                if ($shared) get_option(CURSOR);
                $break();
                $look($label);
                $scheduled = false;
                $visitor = fopen((new ReflectionClass(TranslationBlocks::class))->getFileName(), 'rb');
                if ($obstacle === 'lock') flock($visitor, LOCK_SH);
                else $failing = CURSOR;
                $atRequest = static function () use ($visitor, &$failing) { flock($visitor, LOCK_UN); $failing = null; };
                $watch($label, $run);
                $atRequest = $failing = null;
                fclose($visitor);
                checkRecovery((bool) $scheduled, "$label: no new run is planned");
                $asked = [];
                for ($i = 0; $i < 2; $i++) $watch("$label, run $i", $drain);
                checkRecovery($read() === $expect(['Einzeln' => 6] + $start) && min($asked) >= 5, "$label: not repaired later");
            }
        }
    }
}
$shared = false;

// A protected single value was being replaced. A failed poll in between must not forget that.
for ($stop = 1; ; $stop++) {
    $db = $begin;
    $memory = $latest = [];
    $feed = $history + [6 => $single(6, 'Einzeln')];
    $writes = 0;
    $ended = false;
    $atWrite = static function (string $name) use (&$writes, &$ended, $stop) {
        if ($name !== 'deepglot_runtime_refresh_lock' && ++$writes === $stop) throw new DomainException($ended = $name);
    };
    try { $drain(); } catch (DomainException $error) {}
    $atWrite = null;
    unset($db['deepglot_runtime_refresh_lock']);
    $label = "failed poll after an end before write $stop";
    $look($label);
    $down = true;
    $refresh();
    unset($db[CURSOR]);
    $look("$label, row lost");
    $watch("$label, repaired", $refresh);
    $down = false;
    for ($i = 0; $i < 2; $i++) $watch("$label, run $i", $drain);
    checkRecovery($read() === $expect(['Einzeln' => 6] + $start), "$label: not recovered");
    if (!$ended) break;
}

// The database refuses any single write of an event, then the row is lost.
foreach ($next as $kind => [$event, $changes]) {
    for ($refused = 1; ; $refused++) {
        $db = strpos($kind, 'large') ? $beginLarge : $begin;
        $memory = $latest = [];
        $feed = $history;
        elsewhere(static fn() => TranslationEditions::accept($offer(hash('sha256', 'B'), 6)));
        $feed[6] = $event;
        $writes = 0;
        $which = '';
        $atWrite = static function (string $name) use (&$writes, &$failing, &$which, $refused) {
            $failing = null;
            if ($name !== 'deepglot_runtime_refresh_lock' && ++$writes === $refused) $failing = $which = $name;
        };
        $drain();
        $atWrite = $failing = null;
        $label = "$kind, write $refused refused ($which), row lost";
        $look($label);
        unset($db[CURSOR]);
        $look("$label, damaged");
        $down = true;
        $watch("$label, repaired", $drain);
        $down = false;
        for ($i = 0; $i < 2; $i++) $watch("$label, run $i", $drain);
        checkRecovery($read() === $expect($changes + $start), "$label: not recovered " . json_encode($read()));
        if (!$which) break;
    }
    checkRecovery($refused > 3, 'Fixture refused nothing');
}

// The replaced protected value cannot be removed: no repair yet, instead of showing it again.
for ($stop = 1; ; $stop++) {
    $db = $begin;
    $memory = $latest = [];
    $feed = $history + [6 => $single(6, 'Einzeln')];
    $writes = 0;
    $ended = false;
    $atWrite = static function (string $name) use (&$writes, &$ended, $stop) {
        if ($name !== 'deepglot_runtime_refresh_lock' && ++$writes === $stop) throw new DomainException($ended = $name);
    };
    try { $drain(); } catch (DomainException $error) {}
    $atWrite = null;
    unset($db['deepglot_runtime_refresh_lock'], $db[CURSOR]);
    $label = "deletion refused after an end before write $stop";
    $look($label);
    $failing = 'edits';
    $watch("$label, refused", $drain);
    $failing = null;
    for ($i = 0; $i < 2; $i++) $watch("$label, run $i", $drain);
    checkRecovery($read() === $expect(['Einzeln' => 6] + $start), "$label: not recovered");
    if (!$ended) break;
}

// Position and copy are damaged. The object cache still helps, otherwise the feed starts again.
foreach ($damages as $damage => $break) {
    foreach ([substr($begin[COPY], 0, -40), substr($begin[COPY], 0, 60) . ';}', ''] as $copy) {
        foreach ([false, true] as $shared) {
            $db = $begin;
            $memory = $latest = $asked = [];
            $feed = $history + [6 => $single(6, 'Einzeln')];
            if ($shared) get_option(CURSOR);
            $break();
            $db[COPY] = $copy;
            for ($i = 0; $i < ($shared ? 2 : 4); $i++) $drain();
            checkRecovery($read() === $expect(['Einzeln' => 6] + $start) && (!$shared || min($asked) >= 5), "$damage, copy damaged: standing still");
        }
    }
}
$shared = false;

// Neither copy nor object cache: the feed starts again instead of standing still.
$db = $begin;
$db[CURSOR] = 'unreadable';
unset($db[COPY]);
$feed = $history + [6 => $single(6, 'Einzeln')];
for ($i = 0; $i < 4; $i++) $drain();
checkRecovery($read() === $expect(['Einzeln' => 6] + $start), 'Standing still without a copy');

// After an update of the plugin the first poll creates the copy, without any new event.
foreach ([$position, array_diff_key($position, ['service' => 1])] as $earlier) {
    $db = $begin;
    $memory = $latest = $asked = [];
    $feed = $history;
    unset($db[COPY]);
    $db[CURSOR] = serialize($earlier);
    $refresh();
    checkRecovery(unserialize($db[CURSOR])['service'] === $position['service'], 'The service of an earlier group is unknown');
    unset($db[CURSOR]);
    $look('updated plugin');
    $feed[6] = $single(6, 'Einzeln');
    $watch('updated plugin', $drain);
    checkRecovery($read() === $expect(['Einzeln' => 6] + $start) && min($asked) >= 5, 'No copy after an update');
}

// Another server stores its position first: the copy follows the stored one.
$db = $begin;
$memory = [];
$atWrite = static function (string $name) use (&$db, &$atWrite, $position) {
    if ($name !== CURSOR) return;
    $atWrite = null;
    $db[CURSOR] = serialize(['cursor' => '9'] + $position);
};
$drain();
$atWrite = null;
checkRecovery(unserialize($db[CURSOR])['cursor'] === '9' && $db[COPY] === $db[CURSOR], 'The copy differs from the stored position');

// A new installation has nothing to repair.
$db = array_intersect_key($begin, [Options::OPTION_KEY => 1]);
elsewhere(static fn() => TranslationBlocks::repair());
checkRecovery(!isset($db[CURSOR]) && !isset($db[COPY]), 'A new installation got a position');

// A new key. Until its first poll nothing proves that it belongs to the same
// project: groups and editions are not shown, and no older text instead.
foreach ([['renewed', 'generation-1', true], ['fixture', 'generation-1', true], ['renewed', 'generation-2', false]] as [$newKey, $serviceGeneration, $same]) {
    foreach ([[false, false], [true, false], [false, true], [true, true]] as [$interrupted, $busy]) {
        $label = ($newKey === 'fixture' ? 'wrong key and back' : ($same ? 'same project' : 'other project')) . ($interrupted ? ', interrupted switch' : '') . ($busy ? ', lock busy' : '');
        $db = $begin;
        $memory = $latest = [];
        $feed = $history;
        if ($interrupted) {
            elsewhere(static fn() => TranslationEditions::accept($offer(hash('sha256', 'B'), 6)));
            $feed[6] = $group(6, '/en/edition/', hash('sha256', 'B'));
            $atWrite = static function (string $name) use (&$db) {
                if ($name === CURSOR && strpos($db['deepglot_active_editions'], '"before"') !== false) throw new DomainException('ended');
            };
            try { $drain(); } catch (DomainException $error) {}
            $atWrite = null;
            unset($db['deepglot_runtime_refresh_lock'], $feed[6]);
            checkRecovery(isset(unserialize($db[CURSOR])['switching']), 'Fixture was not interrupted');
        }
        $look($label);
        elsewhere(static fn() => update_option(Options::OPTION_KEY, ['api_key' => 'renewed', 'target_language_generations' => []] + $settings));
        $down = true;
        if ($newKey === 'fixture') {
            $refresh();
            $look("$label, wrong key");
            elsewhere(static fn() => update_option(Options::OPTION_KEY, ['target_language_generations' => []] + $settings));
        }
        $waiting = $look("$label, saved");
        checkRecovery($newKey === 'fixture' || array_diff_key($waiting, ['Einzeln' => 1]) === [], "$label: old group shown before the first poll");
        $refresh();
        checkRecovery($look("$label, service unreachable") === $waiting, "$label: a failed poll changed the page");
        $down = false;
        if (!$same) {
            // The feed of another project never contains the texts of this one.
            $feed = [];
            $refresh();
            $drain();
            checkRecovery($read() === [], "$label: texts of the old project shown");
            checkRecovery(Client::cacheCursorFor(elsewhere(static fn() => get_option(CURSOR)), $identityOf($newKey)) === '0', "$label: old position kept");
            continue;
        }
        if ($busy) {
            // The first poll cannot take over the position, the next run can.
            $visitor = fopen((new ReflectionClass(TranslationBlocks::class))->getFileName(), 'rb');
            flock($visitor, LOCK_SH);
            $watch("$label, first poll", $refresh);
            fclose($visitor);
            checkRecovery((bool) $scheduled, "$label: no new run is planned");
            $watch("$label, next run", $drain);
        } else $watch("$label, first poll", $refresh);
        // Single values are requested again after a new key, as before.
        $expected = array_diff_key($expect($start), ['Einzeln' => 1]);
        checkRecovery($look($label) === $expected, "$label: state not taken over " . json_encode($read()));
        checkRecovery(unserialize($db[CURSOR])['identity'] === $identityOf($newKey) && !isset(unserialize($db[CURSOR])['switching'])
            && $db[Client::BLOCK_OWNER] === $identityOf($newKey), "$label: position not taken over");
        $asked = [];
        $feed += [6 => $single(6, 'Einzeln'), 7 => $single(7, 'G1')];
        for ($i = 0; $i < 2; $i++) $watch("$label, run $i", $drain);
        checkRecovery(min($asked) >= 5 && $read() === $expect(['Einzeln' => 6, 'G1' => 7] + $start), "$label: correction not visible");
    }
}

// A copy of the service at another address has the same generation, but may
// count its events differently. Its corrections must not be skipped.
$serviceGeneration = 'generation-1';
$db = $begin;
$memory = [];
$feed = [1 => $single(1, 'Einzeln'), 2 => $group(2, '/en/group/'), 3 => $single(3, 'G1')];
elsewhere(static fn() => update_option(Options::OPTION_KEY, ['api_key' => 'renewed', 'api_base_url' => 'https://copy.invalid',
    'target_language_generations' => []] + $settings));
$refresh();
for ($i = 0; $i < 3; $i++) $drain();
$shown = $read();
checkRecovery(($shown['G1'] ?? '') === '3 G1' && ($shown['G2'] ?? '') === '2 G2', 'Event of another service skipped ' . json_encode($shown));
echo "PositionRecoveryTest: OK ($cases recoveries)\n";
