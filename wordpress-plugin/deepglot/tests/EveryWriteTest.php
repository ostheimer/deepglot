<?php
/**
 * Issue #510: once a visitor has seen the new texts, every request that begins
 * later shows all of them, also one that begins and ends between two writes of
 * another process. A complete page with all 39 uses is rendered before and
 * after every single change of the storage, and the position is lost at every
 * such moment. EarlierProcessTest looks at the end of a process instead, but
 * loses more records. Issue #513: neither may WP Rocket store the old page then.
 * Issues #502 and #501: a new key or address ends before any single write, and
 * nothing of the former project or service stays. Issue #496: the same holds for
 * single corrections and for groups without an edition on the page of an edition.
 */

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

/** A moment at which another request may begin and end. Before a write everything has already been checked. */
function moment(string $what): void { if ($callback = $GLOBALS['atMoment']) $callback($what); }

final class EveryWriteDb
{
    use DeepglotInsertStatements { query as private insert; }
    public $options = 'test_options';
    public $last_error = '';
    /** Like WordPress: an empty value looks like a missing row. */
    public function get_var($key) { return ($GLOBALS['db'][$key] ?? '') === '' ? null : $GLOBALS['db'][$key]; }
    public function get_row($key) { return isset($GLOBALS['db'][$key]) ? (object) ['option_value' => $GLOBALS['db'][$key]] : null; }
    public function query($values) { $changed = $this->insert($values); moment("after $values[0]"); return $changed; }
    public function update($table, $data, $where)
    {
        moment('before ' . $where['option_name']);
        if ($GLOBALS['refuseVisible'] && strpos($data['option_value'], '"selected"')) return 0;
        if (($GLOBALS['db'][$where['option_name']] ?? null) !== $where['option_value']) return 0;
        $GLOBALS['db'][$where['option_name']] = $data['option_value'];
        moment('after ' . $where['option_name']);
        return 1;
    }
    public function delete($table, $where)
    {
        if (($GLOBALS['db'][$where['option_name']] ?? null) !== $where['option_value']) return 0;
        if (!strpos($where['option_name'], 'refresh_lock')) moment('before ' . $where['option_name']);
        unset($GLOBALS['db'][$where['option_name']]);
        return 1;
    }
}
$wpdb = new EveryWriteDb();
$db = $memory = $persistent = $feed = [];
$atMoment = $atRequest = $failing = $refused = null;
$atWrite = static function (string $name) { moment("before $name"); };
// A persistent object cache is shared, but each request also remembers what it has read from it.
$shared = $down = $unknownStatement = $refuseVisible = false;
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
            $memory[$key] = $GLOBALS['db'][$key] ?? null;
            if ($shared) $persistent[$key] = $memory[$key];
        }
    }
    return $memory[$key] === null ? $default : maybe_unserialize($memory[$key]);
}
/** Like WordPress: first the row, then the object cache. */
function update_option($key, $value, $autoload = null)
{
    $old = get_option($key, null);
    if ($old === $value || ($old !== null && !isset($GLOBALS['db'][$key]))) return false;
    if ($GLOBALS['refused'] === $key) return false;
    moment("before $key");
    $GLOBALS['db'][$key] = maybe_serialize($value);
    moment("after $key");
    $GLOBALS['memory'][$key] = maybe_serialize($value);
    if ($GLOBALS['shared']) {
        $GLOBALS['persistent'][$key] = maybe_serialize($value);
        moment("cached $key");
    }
    return true;
}
function add_option($key, $value, $deprecated = '', $autoload = null)
{
    return get_option($key, null) !== null || isset($GLOBALS['db'][$key]) ? false : update_option($key, $value);
}
function delete_option($key)
{
    if (!isset($GLOBALS['db'][$key])) return false;
    moment("before $key");
    unset($GLOBALS['db'][$key], $GLOBALS['memory'][$key], $GLOBALS['persistent'][$key]);
    moment("after $key");
    return true;
}
function wp_cache_get($key, $group, $force = false)
{
    $known = $force && $GLOBALS['shared'] ? $GLOBALS['persistent'] : $GLOBALS['memory'];
    // The list is one entry: read again, it replaces what this request has remembered.
    if ($force && $GLOBALS['shared'] && $key === 'notoptions') {
        $GLOBALS['memory'] = array_filter($GLOBALS['memory'], static fn($value) => $value !== null) + array_fill_keys(array_keys($known, null, true), null);
    }
    return $key === 'notoptions' ? array_fill_keys(array_keys($known, null, true), true) : ($known[$key] ?? false);
}
function wp_cache_set($key, $value, $group)
{
    foreach (['memory', 'persistent'] as $layer) {
        foreach ($GLOBALS[$layer] as $name => $known) if ($known === null && !isset($value[$name])) unset($GLOBALS[$layer][$name]);
    }
}
function wp_cache_delete($key, $group)
{
    foreach (['memory', 'persistent'] as $layer) if (($GLOBALS[$layer][$key] ?? null) !== null) unset($GLOBALS[$layer][$key]);
    if ($GLOBALS['shared']) moment("forgotten $key");
}
function get_transient($key) { return get_option('_transient_' . $key); }
function set_transient($key, $value, $ttl) { return update_option('_transient_' . $key, $value); }
function delete_transient($key) { return delete_option('_transient_' . $key); }
function add_action($hook, $callback, $priority = 10, $arguments = 1) { $GLOBALS['hooks'][$hook][$priority][] = $callback; }
function apply_filters($hook, $value) { return $value; }
/** The purge of a page announces its address to another cache. Here it stands for the files of WP Rocket. */
function do_action($hook, $url = null) { if ($hook === 'litespeed_purge_url' && strpos($url, '/en/article/')) $GLOBALS['file'] = null; }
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
function checkEvery($ok, $message) { if (!$ok) throw new RuntimeException($message); }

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
$process = static fn(string $kind) => $kind === 'poll'
    ? (new SettingsSync($config, new Client($config)))->refreshRuntimeConfig(null, null, true)
    : (new SettingsSync($config, new Client($config)))->drainCacheInvalidationsInBackground(
        Client::configurationIdentityFor($config->getApiKey(), $config->getApiBaseUrl()));
$drain = static fn() => elsewhere(static fn() => $process('background run'));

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
// Three texts occur twice, as on the page the case was reported for.
$uses = array_merge($source, [$source[0], $source[17], $source[35]]);
$page = static fn(array $texts): array => array_merge($texts, [$texts[0], $texts[17], $texts[35]]);
$single = static fn(int $event, string $text, string $value): array => ['id' => (string) $event, 'targetLang' => 'en', 'cacheKey' => $key($text),
    'replacement' => ['sourceLang' => 'de', 'value' => $value, 'paths' => ['/en/article/']]];
$read = static fn(): array => elsewhere(static function () use ($uses): array {
    $hits = (new TranslationCache())->getMany($uses, 'de', 'en');
    return array_map(static fn($text) => $hits[$text] ?? null, $uses);
});

$first = $version('A');
$first[17] = 'First correction.';
/** Stored so far: the starting texts, and 33 groups of other pages in the position unless there is none yet. */
$prepare = static function (string $start) use ($single, &$db, &$memory, &$persistent, &$feed, &$shared, $settings, $source, $offer, $switch, $drain, $old, $a, $b, $idA, $idB): void {
    $db = $memory = $persistent = $feed = [];
    $shared = false;
    update_option(Options::OPTION_KEY, $settings);
    update_option('deepglot_chain_installation', UUID);
    if ($start !== 'no position') {
        $identity = Client::configurationIdentityFor($settings['api_key'], $settings['api_base_url']);
        $blocks = [];
        // Many groups are kept apart from the position.
        $large = strpos($start, 'large');
        for ($i = 0; $i < ($large ? 605 : 33); $i++) $blocks[sha1("other $i")] = base64_encode("Other $i." . ($large ? str_repeat('x', 700) : ''));
        $record = ['identity' => $identity, 'cursor' => $start === 'corrected edition' ? '0' : '1', 'blocks' => $blocks, 'blockEpoch' => 0, 'blockGeneration' => 'generation-1',
            'service' => TranslationBlocks::service(), 'blockReceipt' => hash('sha256', 'other'), 'fence' => []];
        $record = $start === 'no groups' ? ['identity' => $identity, 'cursor' => '1'] : $record;
        foreach ([CURSOR => $record, COPY => $record] + ($start === 'no groups' ? [] : [Client::BLOCK_OWNER => $identity]) as $name => $value) update_option($name, $value);
    }
    (new TranslationCache())->setMany(array_combine($source, $old), 'de', 'en');
    elsewhere(static fn() => TranslationEditions::accept($offer($idA, $a)));
    elsewhere(static fn() => TranslationEditions::accept($offer($idB, $b)));
    if (strpos($start, 'edition') === 0) {
        $feed = [2 => $switch(2, $a, $idA)];
        $drain();
    }
    if ($start === 'corrected edition') foreach ([1 => $switch(1, $a, $idA), 2 => $single(2, $source[17], 'First correction.')] as $id => $event) {
        $feed[$id] = $event;
        $drain();
    }
};
/** The switch ends right after its selection is stored. Neither the position nor its copy names it. */
$stop = static function () use ($drain, &$db, &$atMoment): void {
    $atMoment = static function (string $what) { if ($what === 'after ' . ACTIVE) throw new DomainException(); };
    try { $drain(); } catch (DomainException $error) {}
    $atMoment = null;
    unset($db['deepglot_runtime_refresh_lock']);
    checkEvery(strpos($db[ACTIVE], '"before"') && !isset(unserialize($db[COPY])['selected']), 'The switch was not stopped there');
};
/** The switch ends right before it becomes visible. Only the copy of the position names it. */
$interrupt = static function () use ($drain, $key, $source, &$db, &$atMoment): void {
    $texts = static function (string $name) use (&$db, $key, $source) {
        return array_map(static fn($at) => unserialize($db[$name] ?? '')['blocks'][$key($source[$at])] ?? null, [0, 17]);
    };
    $ahead = static fn(): bool => $texts(COPY) !== $texts(CURSOR);
    $atMoment = static function (string $what) use ($ahead) {
        if ($what === 'before ' . CURSOR && $ahead()) throw new DomainException();
    };
    try { $drain(); } catch (DomainException $error) {}
    $atMoment = null;
    unset($db['deepglot_runtime_refresh_lock']);
    checkEvery($ahead() && isset(unserialize($db[CURSOR])['switching']), 'The switch was not interrupted there');
};

$corrected = static fn(array $texts): array => array_replace($texts, [17 => 'Corrected by hand.']);
$elsewhere = $single(4, 'Another page', 'Correction elsewhere.');
// Name => [starting texts, before, after, interrupted, service sends, seen from the start]
$cases = [
    'first switch to A' => ['single values', $old, $a, false, [3 => $switch(3, $a, $idA)]],
    'A to B' => ['edition', $a, $b, false, [3 => $switch(3, $b, $idB)]],
    'first event of the site' => ['no position', $old, $a, false, [3 => $switch(3, $a, $idA)]],
    'first event of the site, no edition' => ['no position', $old, $a, false, [3 => $switch(3, $a, null)]],
    'correction of a single text' => ['single values', $old, $corrected($old), false, [3 => $single(3, $source[17], 'Corrected by hand.')]],
    'correction within A' => ['edition', $a, $corrected($a), false, [3 => $single(3, $source[17], 'Corrected by hand.')]],
];
foreach (['A' => ['single values', $old, $a, true, [3 => $switch(3, $a, $idA)]],
    'B' => ['edition', $a, $b, true, [3 => $switch(3, $b, $idB)]],
    'A, no edition' => ['single values', $old, $a, true, [3 => $switch(3, $a, null)]]] as $name => $case) {
    $cases["interrupted switch to $name"] = $case;
    $cases["interrupted switch to $name, withdrawn"] = array_replace($case, [4 => []]);
    if ($name !== 'A, no edition') $cases["interrupted switch to $name, withdrawn, correction elsewhere"] = array_replace($case, [4 => [4 => $elsewhere]]);
}
// Without a commit of its own such a correction was visible early, or came back.
$correct = [3 => $single(3, $source[17], 'Corrected by hand.')];
$cases['correction of a single text, no groups'] = array_replace($cases['correction of a single text'], ['no groups']);
$cases['correction of a corrected text'] = ['corrected edition', $first, $corrected($first), false, $correct];
$cases['interrupted correction within A'] = ['edition', $a, $corrected($a), true, $correct];
$cases['interrupted correction within A, withdrawn, correction elsewhere'] = ['edition', $a, $corrected($a), true, [4 => $elsewhere]];
$cases['group without an edition after A'] = ['edition', $a, $b, false, [3 => $switch(3, $b, null)]];
$cases['interrupted group after A, no edition, withdrawn, correction elsewhere'] = ['edition', $a, $b, true, [4 => $elsewhere]];

$cases['interrupted first event'] = ['no position', $old, $a, true, [3 => $switch(3, $a, $idA)]];
$cases['interrupted first event, no edition'] = ['no position', $old, $a, true, [3 => $switch(3, $a, null)]];

$from = $to = [];
$seen = $lost = false;
$looks = $processes = 0;
$last = $file = null;
// Every page rendered so far, with the position it was rendered with. A slow request may store it at any later moment.
$stores = false;
$rendered = [];
// A writer holds this lock. Rocket stores nothing meanwhile.
$unlocked = static function (): bool {
    $reader = fopen(__DIR__ . '/../includes/Support/TranslationBlocks.php', 'rb');
    return flock($reader, LOCK_SH | LOCK_NB);
};
// Text the position itself must hold before it is visible. Null if a correction changes only a single value,
// false on a site without any group, where the value alone decides.
$group = $key($source[0]);
$look = static function (string $when, bool $trace) use ($read, $page, &$from, &$to, &$seen, &$lost, &$looks, &$last, &$group, &$atMoment, &$db, &$persistent, &$stores, &$rendered, &$file, $unlocked): void {
    // Without any change the page is the same.
    $free = $stores && $unlocked();
    if ($last === [$db, $persistent, $seen, $free]) return;
    $hook = $atMoment;
    $atMoment = null;
    $before = $persistent;
    $shown = $read();
    if ($stores) {
        $record = elsewhere(static fn() => TranslationBlocks::record());
        $rendered[md5(serialize([$record, $shown]))] = [$record, $shown];
        foreach ($free ? $rendered : [] as [$position, $slow]) {
            // The latest version is already seen or shown right now. An older file would hide it.
            if (TranslationBlocks::storable($position) && ($file === null || $slow === $page($from))) $file = $slow;
        }
        checkEvery($file === null || $file === $page($to) || !$seen && $shown === $page($from), "$when: Rocket serves the old page");
    }
    // A visitor also fills the object cache. Without that, the next one starts where this one did.
    if (!$trace) $persistent = $before;
    $atMoment = $hook;
    $looks++;
    $new = $shown === $page($to);
    checkEvery($new || $shown === $page($from), "$when: mixed or incomplete page " . json_encode(array_diff_assoc($shown, $page($from))));
    checkEvery($new || !$seen, "$when: a request that began later shows the old version again");
    // With an intact position nothing is visible before the position itself holds it.
    $position = maybe_unserialize($db[CURSOR] ?? '');
    checkEvery($lost || !$new || $group === false || max((int) ($position['cursor'] ?? 0), (int) ($position['selected'] ?? 0)) >= 3
        && ($group === null || ($position['blocks'][$group] ?? null) === base64_encode($to[$group === $GLOBALS['key']($GLOBALS['source'][17]) ? 17 : 0])), "$when: visible too early");
    $seen = $seen || $new;
    $last = [$db, $persistent, $seen, $free];
};

/**
 * One process, optionally one that has read the position before, then the next
 * ones. The position is lost at moment $number, in the row or also in the
 * object cache, which may forget it only at moment $forgets. Null if that
 * moment does not exist.
 */
$run = static function (string $label, array $begin, array $history, string $kind, bool $early, string $cache, string $how, int $number, ?int $forgets = null, bool $overtaken = false)
    use (&$db, &$memory, &$persistent, &$shared, &$feed, &$down, &$unknownStatement, &$refuseVisible, &$from, &$to, &$seen, &$lost, &$last, &$atMoment, &$atRequest, &$processes, &$rendered, &$file, $look, $read, $page, $process, $drain, $uses): ?string {
    $db = $begin;
    $memory = $persistent = [];
    $feed = $history;
    $seen = $lost = false;
    $last = $file = null;
    $rendered = [];
    $shared = $cache !== 'none';
    $trace = $cache !== 'no trace';
    if ($shared) elsewhere(static fn() => array_map('get_option', [CURSOR, COPY, ACTIVE]));
    $count = 0;
    $at = $evicted = null;
    $watch = static function (string $what) use (&$count, &$at, &$evicted, &$db, &$persistent, &$lost, &$unknownStatement, $label, $look, $number, $forgets, $how, $cache, $trace) {
        $count++;
        $when = "$label, " . ($at === null ? 'intact' : "position $how at moment $number ($at)" . ($evicted === null ? '' : ", forgotten at $forgets ($evicted)"))
            . ", now moment $count ($what)";
        $look($when, $trace);
        if ($count === $number) {
            $at = $what;
            // Only a single statement leaves nothing between check and write.
            // Without it a gap stays if another event follows a withdrawn switch, or for a group without an edition.
            if ($unknownStatement && $what === 'before ' . COPY && preg_match('/correction elsewhere|no edition/', $label)) return;
            $lost = true;
            if (strpos($how, 'damaged') === false) unset($db[CURSOR]);
            elseif (isset($db[CURSOR])) $db[CURSOR] = substr($db[CURSOR], 0, (int) (strlen($db[CURSOR]) / 2));
            foreach (['copy' => COPY, 'owner' => Client::BLOCK_OWNER, 'selection' => ACTIVE] as $other => $name) {
                if (strpos($how, $other)) unset($db[$name], $persistent[$name]);
            }
            if ($cache !== 'keeps it') unset($persistent[CURSOR]);
            $look("$when, lost", $trace);
        }
        if ($count === $forgets) {
            $evicted = $what;
            unset($persistent[CURSOR]);
            $look("$when, forgotten", $trace);
        }
    };
    elsewhere(static function () use ($early, $overtaken, $uses, $watch, $process, $drain, $kind, &$db, &$persistent, &$atMoment, &$atRequest) {
        if ($early) (new TranslationCache())->getMany($uses, 'de', 'en');
        $atMoment = $watch;
        $watch('start');
        // While this process waits for the service, its lease expires and another one switches completely.
        if ($overtaken) $atRequest = static function () use ($drain, &$db, &$persistent, &$atRequest) {
            $atRequest = null;
            unset($db['deepglot_runtime_refresh_lock'], $persistent['deepglot_runtime_refresh_lock']);
            $drain();
        };
        $process($kind);
        $watch('end');
    });
    unset($db['deepglot_runtime_refresh_lock'], $persistent['deepglot_runtime_refresh_lock']);
    $refuseVisible = false;
    // The next processes, first without the service. More than two only if nothing could be read at first.
    $down = true;
    $drain();
    $down = false;
    for ($i = 0; $i < 4 && ($i < 2 || $read() !== $page($to)); $i++) $drain();
    $watch('all runs');
    $atMoment = null;
    $processes++;
    checkEvery($read() === $page(isset($history[3]) || $seen ? $to : $from), "$label, position $how at $number ($at): standing still");
    return $forgets === null ? $at : $evicted;
};
foreach ($cases as $name => [$start, $from, $to, $interrupted, $sends]) {
    $prepare($start);
    $feed += strpos($name, 'interrupted correction') === 0 ? $correct
        : [3 => $start === 'edition' ? $switch(3, $b, strpos($name, 'no edition') ? null : $idB) : $switch(3, $a, strpos($name, 'no edition') ? null : $idA)];
    if ($interrupted) $interrupt();
    $begin = $db;
    $group = strpos($name, 'no groups') ? false : (strpos($name, 'correction of a single text') === 0 ? null : $key($source[strpos($name, 'group') === false && preg_match('/correction (within|of)/', $name) ? 17 : 0]));
    foreach (['poll', 'background run'] as $kind) {
        foreach ($interrupted ? [true, false] : [false] as $early) {
            // Without the switch in the feed the two kinds and what was read before hardly differ.
            if ((!isset($sends[3]) || $start === 'no position' && $interrupted) && $early !== ($kind === 'poll')) continue;
            foreach (['none', 'keeps it', 'forgets it', 'no trace'] as $cache) {
                // Rarely different, so that a part of the cases is enough.
                if ($cache !== 'none' && strpos($name, 'interrupted first event') === 0) continue;
                // These go the same ways as the cases above. One kind each is enough.
                if (preg_match('/after A|no groups|corrected text|interrupted correction/', $name) && $cache !== ($kind === 'poll' ? 'none' : 'keeps it')) continue;
                if ($cache === 'no trace' && ($kind === 'poll' || !$interrupted)) continue;
                if ($cache === 'forgets it' && $kind === 'poll' && !$early && $interrupted) continue;
                foreach ($cache === 'none' && $kind === 'poll' ? ['lost', 'damaged'] : ['lost'] as $how) {
                    $label = "$name, $kind" . ($early ? ' that has read before' : '') . ", object cache: $cache";
                    for ($number = 1; $run($label, $begin, $sends, $kind, $early, $cache, $how, $number) !== null; $number++);
                    checkEvery($number > 10, "$label: no moment was reached");
                }
            }
        }
    }
    // A database that refuses the conditional statement: no standstill, and a gap only in the cases named above.
    $unknownStatement = true;
    for ($number = 1; $run("$name, statement refused", $begin, $sends, 'background run', false, 'none', 'lost', $number) !== null; $number++);
    $unknownStatement = false;
}

// WP Rocket stores pages, also slow ones that began earlier. Another record may be lost with the position.
$stores = true;
foreach (['first switch to A', 'A to B', 'first event of the site', 'interrupted switch to A', 'interrupted switch to B', 'interrupted first event',
    'first switch to A, stopped earlier', 'A to B, stopped earlier',
    'correction of a single text', 'interrupted correction within A'] as $name) {
    [$start, $from, $to, $interrupted, $sends] = $cases[str_replace(', stopped earlier', '', $name)];
    $prepare($start);
    $feed += $sends;
    $group = $name === 'correction of a single text' ? null : $key($source[strpos($name, 'correction') === false ? 0 : 17]);
    if ($interrupted) $interrupt();
    elseif (strpos($name, 'stopped')) $stop();
    $begin = $db;
    foreach (['lost', 'lost with its copy', 'lost with the owner', 'lost with the selection',
        'damaged', 'damaged and its copy lost', 'damaged and the owner lost', 'damaged and the selection lost'] as $how) {
        // Without position and copy the feed starts again. A correction is then visible shortly before its stored page is removed.
        if (strpos($name, 'correction') !== false && strpos($how, 'copy')) continue;
        // What the process has read before makes no difference here, so each half of the cases covers one of both.
        for ($number = 1; $run("$name, pages are stored", $begin, $sends, 'poll', strpos($how, 'lost') === 0, 'none', $how, $number) !== null; $number++);
        checkEvery($number > 10, "$name: no moment was reached");
    }
}
$stores = false;

// The object cache still knows the position when its row is lost, and forgets it at any later moment.
foreach (['interrupted switch to A', 'interrupted switch to B', 'interrupted switch to A, no edition',
    'interrupted first event', 'interrupted first event, no edition', 'correction within A'] as $name) {
    [$start, $from, $to, $interrupted, $sends] = $cases[$name];
    $prepare($start);
    $feed += $sends;
    if ($interrupted) $interrupt();
    $group = $key($source[$interrupted ? 0 : 17]);
    $kept = $db;
    foreach ($interrupted ? ['', ', no copy of the position'] : [''] as $copy) {
        $begin = $kept;
        if ($copy) unset($begin[COPY]);
        // Right before the switch goes on, or anywhere within the correction.
        for ($number = $interrupted ? 1 : 5; $number < ($interrupted ? 3 : 25); $number++) {
            for ($forgets = $number + 1; $run("$name$copy, object cache forgets later", $begin, $sends, 'poll', false,
                'keeps it', 'lost', $number, $forgets) !== null; $forgets++);
            checkEvery($forgets > $number + 10, 'The object cache never forgot');
        }
    }
}
$group = $key($source[0]);

// The process ends before any write. Then something is lost or damaged, or the key changes, and a request
// that is still running stores an old value. A text on several pages has the same version on all of them,
// and one that nobody has seen never appears after its event was withdrawn.
$pages = [$uses, [$source[17], 'Only here'], [$source[17]]];
$shown = static fn(): array => array_map(static fn($texts) => elsewhere(static fn() => (new TranslationCache())->getMany($texts, 'de', 'en')[$source[17]] ?? null), $pages);
$endings = 0;
foreach (['edition', 'edition, large', 'single values', 'no groups'] as $start) foreach ([
    'correction' => [$single(3, $source[17], 'Corrected by hand.'), 'Corrected by hand.'],
    'group without an edition' => [$switch(3, $b, null), $b[17]],
] as $what => [$event, $value]) {
    $edition = strpos($start, 'edition') === 0;
    if (!$edition && $what !== 'correction') continue;
    $prepare($start);
    (new TranslationCache())->set('Only here', 'de', 'en', 'Only here (en).');
    $begin = $db;
    $slow = elsewhere(static fn() => TranslationBlocks::record());
    $feed = [3 => $event];
    for ($stop = 1, $ended = ''; $ended !== null; $stop++) {
        $db = $begin;
        $writes = 0;
        $ended = null;
        $atMoment = static function (string $at) use (&$writes, &$ended, $stop) {
            if (strpos($at, 'before') === 0 && !strpos($at, 'refresh_lock') && ++$writes === $stop) throw new DomainException($ended = $at);
        };
        try { $drain(); } catch (DomainException $error) {}
        $atMoment = null;
        unset($db['deepglot_runtime_refresh_lock']);
        $kept = $db;
        $visible = $shown();
        checkEvery(!in_array($value, $visible, true) || !elsewhere(static fn() => TranslationBlocks::storable($slow)),
            "$start, $what ended before write $stop ($ended): Rocket may store a page with the old text");
        // Without an edition nothing but the single value holds the text.
        if (!$edition) continue;
        foreach (['nothing', CURSOR, CURSOR . ' ' . COPY, CURSOR . ' ' . ACTIVE, CURSOR . ' ' . Client::BLOCK_OWNER, "deepglot_edition_$idA", 'group page', 'key'] as $how) {
            if ($how === 'group page' && $start === 'edition') continue;
            // Before the first poll with a new key, and without its group, a single value counts as always.
            foreach (in_array($how, ['group page', 'key'], true) ? [false] : [false, true] as $late) {
                $db = $kept;
                foreach (explode(' ', $how) as $name) unset($db[$name]);
                if ($how === 'group page') foreach (array_keys($db) as $name) if (strpos($name, 'deepglot_group_' . $key($source[17])[0]) === 0) $db[$name] = 'damaged';
                if ($how === 'key') $db[Options::OPTION_KEY] = serialize(['api_key' => 'other', 'target_language_generations' => []] + $settings);
                // The answer was requested before, and names the text of that time.
                if ($late && $visible === [$a[17], $a[17], $a[17]]) elsewhere(static fn() => (new TranslationCache())->set($source[17], 'de', 'en', 'Late old value.'));
                $label = "$start, $what ended before write $stop ($ended), then lost or damaged: $how" . ($late ? ', late value' : '');
                $now = $shown();
                checkEvery(count(array_unique(array_filter($now, 'is_string'))) < 2, "$label: pages differ " . json_encode($now));
                checkEvery(!in_array('Late old value.', $now, true), "$label: an old value is shown");
                if ($how === CURSOR) checkEvery(!in_array(null, $now, true), "$label: gap");
                $seen = in_array($value, array_merge($visible, $now), true);
                $feed = [4 => $elsewhere];
                for ($i = 0; $i < 3; $i++) $drain();
                checkEvery($seen || !in_array($value, $shown(), true), "$label: withdrawn, but appears later " . json_encode($shown()));
                $feed = [3 => $event];
                $endings++;
            }
        }
    }
    checkEvery($stop > 8, "$what: no write was reached");
}

// Nothing is lost and nothing ends early, but one text of the edition was withdrawn before. The next corrections
// arrive together, one for this text. No text goes back to the version before.
foreach ([false, true] as $cached) {
    $prepare('edition');
    $shared = $cached;
    $feed = [3 => array_diff_key($single(3, $source[17], ''), ['replacement' => 1])];
    $drain();
    checkEvery($read()[17] === null && $read()[5] === $a[5], 'Fixture: the text was not withdrawn');
    $feed = [4 => $single(4, $source[17], 'Corrected by hand.'), 5 => $single(5, $source[5], 'Also corrected.')];
    $steps = [];
    $atMoment = static function (string $at) use (&$atMoment, &$steps, $read) {
        [$hook, $atMoment] = [$atMoment, null];
        [$steps[], $atMoment] = [[$read()[5], $read()[17]], $hook];
    };
    $drain();
    $atMoment = null;
    $steps[] = [$read()[5], $read()[17]];
    $changes = array_values(array_filter($steps, static fn($step, $at) => !$at || $step !== $steps[$at - 1], ARRAY_FILTER_USE_BOTH));
    checkEvery($changes === [[$a[5], null], ['Also corrected.', 'Corrected by hand.']], 'Corrections of one batch appear one by one, or go back: ' . json_encode($changes));
}
$shared = false;

// Position and copy were lost, so that a correction arrives while the position holds no group. It ends right after
// its commit, and the single value is gone as well: the correction still counts beside the edition.
$prepare('edition');
unset($db[CURSOR], $db[COPY]);
$feed = $correct;
$atMoment = static function (string $at) use (&$db) {
    if ($at === 'before ' . ACTIVE && isset($db[CURSOR])) throw new DomainException();
};
$ended = false;
try { $drain(); } catch (DomainException $error) { $ended = true; }
$atMoment = null;
checkEvery($ended && unserialize($db[CURSOR])['cursor'] === '3', 'Fixture: the correction did not end after its commit');
foreach (array_keys($db) as $name) if (strpos($name, '_transient_') === 0 && strpos($name, $key($source[17]))) unset($db[$name]);
checkEvery($read() === $page($corrected($a)), 'A committed correction does not count beside the edition');

// A text of the edition that was withdrawn and corrected is held by its single value alone. The next correction
// of it becomes visible together with the others, in any order, and on every page at once.
$withdraw = static fn(int $id, int $at): array => array_diff_key($single($id, $source[$at], ''), ['replacement' => 1]);
$deliver = static function (array $events) use (&$feed, $drain): void {
    foreach ($events as $id => $event) {
        $feed = [$id => $event];
        $drain();
    }
};
foreach ([[17, 5], [5, 17]] as $order) {
    $prepare('edition');
    $deliver([3 => $withdraw(3, 5), 4 => $single(4, $source[5], 'Five, first.'), 5 => $withdraw(5, 17)]);
    $feed = [];
    foreach ($order as $i => $at) $feed[6 + $i] = $single(6 + $i, $source[$at], "Corrected $at.");
    $steps = [[$read()[5], $read()[17]]];
    $atMoment = static function (string $when) use (&$atMoment, &$steps, $read) {
        [$hook, $atMoment] = [$atMoment, null];
        $now = [$read()[5], $read()[17]];
        if ($now !== end($steps)) $steps[] = $now;
        $atMoment = $hook;
    };
    $drain();
    $atMoment = null;
    checkEvery($steps === [['Five, first.', null], ['Corrected 5.', 'Corrected 17.']], 'Order ' . implode(', ', $order) . ': a correction goes back to an older one: ' . json_encode($steps));
}
// The same text on another page, while a further single value of the edition has expired.
$prepare('edition');
$deliver([3 => $withdraw(3, 5), 4 => $single(4, $source[5], 'Five, first.'), 5 => $withdraw(5, 20), 6 => $single(6, $source[20], 'Twenty.')]);
foreach (array_keys($db) as $name) if (strpos($name, '_transient_') === 0 && strpos($name, $key($source[20]))) unset($db[$name]);
$begin = $db;
$feed = [7 => $single(7, $source[5], 'Five, second.')];
for ($stop = 1, $ended = ''; $ended !== null; $stop++) {
    $db = $begin;
    $writes = 0;
    $ended = null;
    $atMoment = static function (string $at) use (&$writes, &$ended, $stop) {
        if (strpos($at, 'before') === 0 && !strpos($at, 'refresh_lock') && ++$writes === $stop) throw new DomainException($ended = $at);
    };
    try { $drain(); } catch (DomainException $error) {}
    $atMoment = null;
    unset($db['deepglot_runtime_refresh_lock']);
    $other = elsewhere(static fn() => (new TranslationCache())->getMany([$source[5]], 'de', 'en')[$source[5]] ?? null);
    checkEvery($read()[5] === $other, "Ended before write $stop ($ended): the page shows '{$read()[5]}', another one '$other'");
}
checkEvery($stop > 8 && $other === 'Five, second.', 'Fixture: no write was reached');

// An older plugin version has settled an interrupted correction and left its batch behind. The next one still counts.
$prepare('edition');
$db[ACTIVE] = serialize(array_map(static fn($entry) => $entry + ['pending' => 3], unserialize($db[ACTIVE])));
$deliver([4 => $single(4, $source[17], 'Corrected by hand.')]);
unset($db[CURSOR], $db[COPY]);
checkEvery($read() === $page($corrected($a)), 'A correction after a batch left behind is lost beside the edition');

// A value nobody can read is refused as a whole, before anything has changed.
$prepare('edition');
$feed = [3 => $single(3, $source[17], " \u{a0} ")];
$kept = [$db[CURSOR], $db[ACTIVE]];
$drain();
checkEvery($read() === $page($a) && [$db[CURSOR], $db[ACTIVE]] === $kept, 'An empty correction has changed something');

// The position itself cannot be written when the switch would become visible.
foreach (['first switch to A', 'A to B'] as $name) {
    [$start, $from, $to, , $sends] = $cases[$name];
    $prepare($start);
    $begin = $db;
    $number = 0;
    do {
        $refuseVisible = true;
        $at = $run("$name, position refused", $begin, $sends, 'poll', false, 'none', 'lost', ++$number);
    } while ($at !== null);
}

// A process that began before the first position existed. Meanwhile another one stores it and switches.
$prepare('no position');
[$from, $to, $begin] = [$old, $a, $db];
foreach (['none', 'keeps it', 'forgets it'] as $cache) {
    foreach (['poll' => $idA, 'background run' => null] as $kind => $edition) {
        for ($number = 1; $run("before the first position, $kind" . ($edition ? '' : ', no edition') . ", object cache: $cache", $begin,
            [3 => $switch(3, $a, $edition)], $kind, true, $cache, 'lost', $number, null, true) !== null; $number++);
        checkEvery($number > 30, 'No other process has overtaken');
    }
}

// The database knows the statement but is busy: nothing is written, not even in another way.
$prepare('single values');
$feed = [3 => $switch(3, $a, $idA)];
$interrupt();
$kept = $db;
$writes = $atWrite;
$atWrite = static function (string $name) use (&$failing) { $failing = $failing === null ? $name : ''; };
$position = unserialize($db[CURSOR]);
checkEvery(!TranslationBlocks::write(COPY, $position, $position) && $db === $kept, 'A busy database was written without the condition');
$atWrite = $writes;
$failing = null;
checkEvery(TranslationBlocks::write(COPY, $position, $position) && $db[COPY] === $db[CURSOR], 'An intact position does not allow the write');

// Another request reads the copy right before it is written, and the object cache keeps what it has read.
foreach (['former copy' => $kept[COPY], 'no copy' => null] as $what => $former) {
    [$db, $memory, $persistent, $shared] = [$kept, [], [], true];
    $db[COPY] = $former;
    if ($former === null) unset($db[COPY]);
    get_option('deepglot_never_stored');
    $between = false;
    $atMoment = static function (string $at) use (&$between, $former) {
        if ($at !== 'before ' . COPY) return;
        $between = true;
        checkEvery(elsewhere(static fn() => get_option(COPY, null)) === maybe_unserialize($former), 'Fixture: another copy was read');
    };
    checkEvery(TranslationBlocks::write(COPY, $position, $position) && $between, "$what: not written");
    $atMoment = null;
    checkEvery(elsewhere(static fn() => get_option(COPY, null)) === $position, "$what: the object cache keeps the state before the write");
}
$shared = false;

// Issues #502 and #501. The site gets the key of another project, or the address of another service.
/** The purge of the whole site that WP Rocket offers. */
function rocket_clean_domain() { $GLOBALS['file'] = null; $GLOBALS['purges']++; }
function doing_action($hook) { return $GLOBALS['early'] && $hook === 'plugins_loaded'; }
function sanitize_text_field($value) { return trim($value); }
/** Unlike above, the settings are stored by the plugin itself. */
$plain = new class extends Options {
    public function getRoutingMode(): string { return 'SUBDIRECTORY'; }
    public function isEnabled(): bool { return true; }
    public function getDomainMappings(): array { return []; }
    public function getUrlSlugMappings(): array { return []; }
};
$refresh = static fn() => elsewhere(static fn() => (new SettingsSync($plain, new Client($plain)))->refreshRuntimeConfig(null, null, true));
$project = static fn(string $generation): array => ['version' => '2026-12-30T00:00:00.000Z', 'sourceLanguage' => 'de', 'targetLanguages' => ['en', 'fr'],
    'targetLanguageGenerations' => ['en' => $generation, 'fr' => "$generation-fr"], 'autoRedirect' => false, 'displayAiNotice' => false, 'automaticTranslation' => true];
/** The next poll and the background run it plans. */
$next = static function () use ($refresh, $plain): void {
    $refresh();
    elsewhere(static fn() => (new SettingsSync($plain, new Client($plain)))->drainCacheInvalidationsInBackground(Client::configurationIdentityForOptions($plain)));
};
/** Like the settings page: nothing of the old identity but the languages is kept. */
$save = static fn(string $key, string $url) => elsewhere(static fn() => update_option(Options::OPTION_KEY,
    ['api_key' => $key, 'api_base_url' => $url, 'target_languages' => ['en', 'fr'], 'target_language_generations' => [], 'saas_project_version' => ''] + $settings));
$all = static fn(): array => array_merge($read(), elsewhere(static fn() => [
    (new TranslationCache())->get('Einzeln', 'de', 'en'), (new TranslationCache())->get('Einzeln', 'de', 'fr')]));
$end = static function (int $stop, callable $run, callable $check) use (&$atMoment, &$db): ?string {
    $writes = 0;
    $ended = null;
    $atMoment = static function (string $what) use (&$writes, &$ended, &$atMoment, $stop, $check) {
        $hook = $atMoment;
        $atMoment = null;
        $check($what);
        $atMoment = $hook;
        if (strpos($what, 'before') === 0 && !strpos($what, 'refresh_lock') && ++$writes === $stop) throw new DomainException($ended = $what);
    };
    try { $run(); } catch (DomainException $error) {}
    $atMoment = null;
    unset($db['deepglot_runtime_refresh_lock']);
    return $ended;
};
$stored = static fn(string $name) => unserialize($GLOBALS['db'][$name] ?? 'a:0:{}');
$none = array_fill(0, count($uses) + 2, null);
$prepare('edition');
$selected = $db;
$purges = 0;
$file = null;
$early = false;
$serviceGeneration = $project('generation-1');
$feed = [];
$refresh();
elsewhere(static function () { foreach (['en', 'fr'] as $language) (new TranslationCache())->set('Einzeln', 'de', $language, 'Old single value.'); });
$whole = array_merge($page($a), ['Old single value.', 'Old single value.']);
checkEvery($all() === $whole, 'Fixture: the old project is incomplete');
$known = $db;
$stops = 0;
$correction = array_replace($none, [17 => 'Corrected by hand.', 37 => 'Corrected by hand.']);
// An earlier plugin version named no service beside a selection.
$unnamed = static function () use (&$db, $stored): void {
    $db[ACTIVE] = serialize(array_map(static fn($entry) => array_diff_key($entry, ['service' => 1]), $stored(ACTIVE)));
};
foreach ([
    'another project' => ['other', 'https://service.invalid', 'generation-2', [9 => $single(9, $source[17], 'Corrected by hand.')], $correction],
    'another project without events' => ['other', 'https://service.invalid', 'generation-2', [], $none],
    // The same generation, but the event has a lower number than the one of the edition.
    'another service' => ['other', 'https://copy.invalid', 'generation-1', [1 => $single(1, $source[17], 'Corrected by hand.')], $correction],
    'another service, same key' => ['fixture', 'https://copy.invalid', 'generation-1', [1 => $single(1, $source[17], 'Corrected by hand.')], $correction],
    'the same project' => ['other', 'https://service.invalid', 'generation-1', [], array_merge($page($a), [null, null])],
] as $name => [$newKey, $address, $generation, $sends, $expected]) {
    foreach (['', ', updated plugin'] as $updated) {
        for ($stop = 1, $ended = ''; $ended !== null; $stop++) {
            [$db, $persistent, $feed] = [$known, [], $sends];
            if ($updated) $unnamed();
            $save($newKey, $address);
            $serviceGeneration = $project($generation);
            $file = 'page of the old project';
            $check = static function (string $when) use ($all, $stored, $expected, $generation, $name, $updated, $stop): void {
                // Until then nobody knows whose key this is.
                if (!($stored(Options::OPTION_KEY)['target_language_generations'] ?? [])) return;
                foreach ($all() as $i => $value) checkEvery($value === null || $value === $expected[$i], "$name$updated, end before write $stop, $when: '$value'");
            };
            $ended = $end($stop, $refresh, $check);
            $check('ended');
            for ($i = 0; $i < 2; $i++) $next();
            checkEvery($all() === $expected, "$name$updated, ended before write $stop ($ended): " . json_encode(array_diff_assoc($all(), $expected)));
            checkEvery($file === null, "$name$updated, ended before write $stop ($ended): Rocket serves a page of the old project");
            checkEvery(!isset($db['deepglot_page_purge_pending']), 'The purge never ends');
            $before = $purges;
            $refresh();
            checkEvery($purges === $before, "$name: purged again without a change");
            $stops++;
        }
        checkEvery($stop > 4, "$name: no write was reached");
    }
}
checkEvery(isset(unserialize($selected[ACTIVE])['/en/article/']['service']), 'A selection names no service');

// The purge waits for init, but the process ends before. The next one makes up for it.
[$db, $feed, $serviceGeneration, $early, $file] = [$known, [], $project('generation-2'), true, 'page of the old project'];
$save('other', 'https://service.invalid');
$refresh();
$early = false;
checkEvery($file !== null && $all() === $none, 'Fixture: the purge did not wait');
$refresh();
checkEvery($file === null, 'Rocket still serves a page of the old project');

// The purge waits for init. Before, another process changes to a third project: its own purge has
// already run, or is still pending as well. The first process has its own memory of the storage.
foreach ([false, true] as $shared) foreach ([false, true] as $pending) {
    [$db, $persistent, $feed, $serviceGeneration, $hooks] = [$known, [], [], $project('generation-2'), []];
    $label = 'Two changes' . ($shared ? ', object cache' : '') . ($pending ? ', both purges pending' : '');
    $save('other', 'https://service.invalid');
    elsewhere(static function () use ($plain, $project, $save, $refresh, $pending, $label, &$early, &$serviceGeneration, &$hooks, &$file) {
        $early = true;
        (new SettingsSync($plain, new Client($plain)))->refreshRuntimeConfig(null, null, true);
        $mine = $hooks['init'];
        elsewhere(static fn() => (new TranslationCache())->set('Einzeln', 'de', 'en', 'Of the second project.'));
        $serviceGeneration = $project('generation-3');
        $save('third', 'https://service.invalid');
        $early = $pending;
        $refresh();
        $early = false;
        ksort($mine);
        foreach ($mine as $callbacks) foreach ($callbacks as $callback) $callback();
        // A slow request stores its old page now. Only the pending purge removes it.
        $file = 'page of the second project';
    });
    checkEvery($all() === $none, "$label: " . json_encode(array_filter($all())));
    $refresh();
    checkEvery($all() === $none && ($file === null) === $pending, "$label: the newer purge was " . ($pending ? 'forgotten' : 'repeated'));
}
$shared = false;

// A poll has read the epochs and waits for the service until its lease expires. Meanwhile the key changes to another project and back.
foreach ([false, true] as $shared) {
    [$db, $persistent, $feed] = [$known, [], []];
    $label = 'Two changes during a poll' . ($shared ? ', object cache' : '');
    $save('fixture', 'https://service.invalid');
    $overtaken = $latest = null;
    $atRequest = static function () use (&$atRequest, &$db, &$persistent, &$serviceGeneration, &$overtaken, &$latest, $project, $save, $refresh, $stored) {
        $atRequest = null;
        $overtaken = array_key_exists(TranslationCache::LANGUAGE_EPOCHS_OPTION, $GLOBALS['memory']);
        foreach (['other' => 'generation-2', 'fixture' => 'generation-1'] as $newKey => $generation) {
            unset($db['deepglot_runtime_refresh_lock'], $persistent['deepglot_runtime_refresh_lock']);
            $save($newKey, 'https://service.invalid');
            $serviceGeneration = $project($generation);
            $refresh();
            if ($newKey === 'other') elsewhere(static fn() => (new TranslationCache())->set('Einzeln', 'de', 'en', 'Of the other project.'));
        }
        $latest = $stored(TranslationCache::LANGUAGE_EPOCHS_OPTION);
    };
    $refresh();
    checkEvery($overtaken === true, "$label: the epochs were not read before");
    checkEvery(!in_array('Of the other project.', $all(), true), "$label: a text of the other project is back");
    foreach ($latest as $language => $epoch) checkEvery($stored(TranslationCache::LANGUAGE_EPOCHS_OPTION)[$language] >= $epoch, "$label: an epoch went back");
    unset($db['deepglot_runtime_refresh_lock']);
}
$shared = false;

// The database refuses the settings: visitors try again only after a while, not with every request.
[$db, $feed, $serviceGeneration] = [$known, [], $project('generation-2')];
$save('other', 'https://service.invalid');
$refused = Options::OPTION_KEY;
$visit = static fn() => elsewhere(static fn() => (new SettingsSync($plain, new Client($plain)))->maybeRefreshRuntimeConfig());
$visit();
$epochs = $stored(TranslationCache::LANGUAGE_EPOCHS_OPTION);
for ($i = 0; $i < 3; $i++) $visit();
checkEvery($epochs && $stored(TranslationCache::LANGUAGE_EPOCHS_OPTION) === $epochs, 'Refused settings: every request retires all texts');
$refused = null;
delete_transient('deepglot_runtime_refresh_backoff');
$visit();
checkEvery($all() === $none && $stored(Options::OPTION_KEY)['target_language_generations'], 'Refused settings: not made up for');

// The texts cannot be retired: the new generation is not named either.
[$db, $feed, $serviceGeneration, $refused] = [$known, [], $project('generation-2'), TranslationCache::LANGUAGE_EPOCHS_OPTION];
$save('other', 'https://service.invalid');
checkEvery(is_wp_error($refresh()) && !$stored(Options::OPTION_KEY)['target_language_generations'], 'The generation was stored without retiring the texts');
$refused = null;
$refresh();
checkEvery($all() === $none, 'Not made up for');

// There and back. What the other project or service sent in between never appears.
foreach ([['other', 'https://service.invalid', 'generation-2'], ['other', 'https://copy.invalid', 'generation-1']] as [$newKey, $address, $generation]) {
    $db = $known;
    $save($newKey, $address);
    [$feed, $serviceGeneration] = [[9 => $single(9, $source[17], 'Of the other one.')], $project($generation)];
    $next();
    checkEvery($read()[17] === 'Of the other one.', "$address: correction not visible");
    $save('fixture', 'https://service.invalid');
    [$feed, $serviceGeneration] = [[2 => $switch(2, $a, $idA)], $project('generation-1')];
    for ($i = 0; $i < 3; $i++) {
        $i ? $next() : $refresh();
        foreach ($read() as $at => $value) checkEvery($value === null || $value === $page($a)[$at], "$address, back again: '$value'");
    }
    checkEvery($read() === $page($a), "$address, back again: incomplete");
}

// Only the plugin is updated: every page stays the same, also before each write and if the position is lost.
// Earlier versions did not always name the service of the position either.
$bare = serialize(array_diff_key(unserialize($known[CURSOR]), ['service' => 1, 'blockGeneration' => 1]));
foreach ([$known, [CURSOR => $bare, COPY => $bare] + $known] as $begin) for ($stop = 1, $ended = ''; $ended !== null; $stop++) {
    [$db, $feed, $serviceGeneration] = [$begin, [], $project('generation-1')];
    $unnamed();
    $same = static function (string $when) use ($all, $whole): void { checkEvery($all() === $whole, "Updated plugin, $when: the page changed"); };
    $before = $purges;
    $same('at first');
    $ended = $end($stop, $refresh, $same);
    $refresh();
    $same('afterwards');
    checkEvery($purges === $before && isset($stored(ACTIVE)['/en/article/']['service']), 'Updated plugin: purged, or the service is not named');
    unset($db[CURSOR]);
    checkEvery($read() === $page($a), 'Updated plugin: the edition is gone with the position');
}

echo "EveryWriteTest: OK ($processes processes, $looks pages, $stops interrupted new keys or addresses)\n";
