<?php
/** Issue #446: an old render ends complete, and a selected edition survives without the service. */

use Deepglot\Api\Client;
use Deepglot\Config\Options;
use Deepglot\Support\TranslationCache;
use Deepglot\Support\TranslationChain;
use Deepglot\Support\TranslationEditions;
use Deepglot\Sync\SettingsSync;

require_once __DIR__ . '/../includes/Autoloader.php';
(new Deepglot\Autoloader(__DIR__ . '/../includes'))->register();

define('DAY_IN_SECONDS', 86400);
define('WP_ROCKET_CACHE_PATH', sys_get_temp_dir() . '/dg-edition-' . bin2hex(random_bytes(6)));
const CURSOR = 'deepglot_url_cache_invalidation_cursor';
const ACTIVE = 'deepglot_active_editions';
const UUID = '00000000-0000-4000-8000-000000000001';

/** Like WordPress: options are remembered per request, also that one is absent. */
final class EditionDb
{
    use DeepglotInsertStatements;
    public $options = 'test_options';
    public $last_error = '';
    public int $reads = 0;
    public function get_var($key) { $this->reads++; return $GLOBALS['db'][$key] ?? null; }
    public function update($table, $data, $where)
    {
        if (($GLOBALS['db'][$where['option_name']] ?? null) !== $where['option_value']) return 0;
        if ($GLOBALS['failVisible'] && strpos($data['option_value'], '"selected"') !== false) return 0;
        if ($callback = $GLOBALS['atWrite']) $callback($where['option_name']);
        $GLOBALS['db'][$where['option_name']] = $data['option_value'];
        return 1;
    }
}
$wpdb = new EditionDb();
$db = $memory = $filters = $requests = [];
$site = 'https://example.invalid';
$atRead = $atWrite = $failing = $failOption = $service = null;
$cron = $failVisible = false;

/** Like WordPress: a cron job on the command line does not see that the site uses https. */
function get_site_url() { return $GLOBALS['cron'] ? str_replace('https://', 'http://', $GLOBALS['site']) : $GLOBALS['site']; }
function maybe_serialize($value) { return is_array($value) ? serialize($value) : $value; }
function maybe_unserialize($value) { return is_string($value) && preg_match('/^a:\d+:/', $value) ? unserialize($value) : $value; }
function get_option($key, $default = false)
{
    global $db, $memory, $wpdb;
    if (!array_key_exists($key, $memory)) {
        $wpdb->reads++;
        $memory[$key] = $db[$key] ?? null;
    }
    return $memory[$key] === null ? $default : maybe_unserialize($memory[$key]);
}
function update_option($key, $value, $autoload = null)
{
    if ($GLOBALS['failOption'] && strpos($key, $GLOBALS['failOption']) === 0) return false;
    // An unchanged value is not written, and a lost row is not created again
    // as long as an object cache still knows it.
    $old = get_option($key, null);
    if ($old === $value || ($old !== null && !isset($GLOBALS['db'][$key]))) return false;
    if ($callback = $GLOBALS['atWrite']) $callback($key);
    $GLOBALS['db'][$key] = $GLOBALS['memory'][$key] = maybe_serialize($value);
    return true;
}
function add_option($key, $value, $deprecated = '', $autoload = null)
{
    return isset($GLOBALS['db'][$key]) ? false : update_option($key, $value);
}
function delete_option($key)
{
    if (!isset($GLOBALS['db'][$key])) return false;
    if ($callback = $GLOBALS['atWrite']) $callback($key);
    unset($GLOBALS['db'][$key], $GLOBALS['memory'][$key]);
    return true;
}
function wp_cache_get($key, $group)
{
    return $key === 'notoptions' ? array_fill_keys(array_keys($GLOBALS['memory'], null, true), true) : false;
}
function wp_cache_set($key, $value, $group)
{
    foreach ($GLOBALS['memory'] as $name => $known) if ($known === null && !isset($value[$name])) unset($GLOBALS['memory'][$name]);
}
function wp_cache_delete($key, $group)
{
    // WordPress remembers an absent option in its own list.
    if (($GLOBALS['memory'][$key] ?? null) !== null) unset($GLOBALS['memory'][$key]);
}
function get_transient($key)
{
    if ($callback = $GLOBALS['atRead']) $callback($key);
    return get_option('_transient_' . $key);
}
function set_transient($key, $value, $ttl) { return update_option('_transient_' . $key, $value); }
function delete_transient($key) { return delete_option('_transient_' . $key); }
function add_filter($hook, $callback, $priority) { $GLOBALS['filters'][] = $callback; }
function add_action($hook, $callback) {}
function apply_filters($hook, $value) { return $value; }
function do_action($hook, $url = null) {}
function untrailingslashit($value) { return rtrim($value, '/'); }
function wp_delete_file_from_directory($file, $dir) { return dirname($file) === $dir && unlink($file); }
function wp_parse_args($value, $defaults) { return $value + $defaults; }
function wp_json_encode($value) { return json_encode($value); }
function is_wp_error($value) { return $value instanceof WP_Error; }
function wp_remote_request($url, $args) { $GLOBALS['requests'][] = $url; $GLOBALS['headers'][] = $args['headers']; return ($GLOBALS['service'])($url, $args); }
function wp_remote_retrieve_response_code($response) { return 200; }
function wp_remote_retrieve_body($response) { return $response['body']; }
function checkEdition($ok, $message) { if (!$ok) throw new RuntimeException($message); }

/** Another PHP process: shares the database, but not what was read before. */
function elsewhere(callable $run)
{
    $mine = $GLOBALS['memory'];
    $hook = $GLOBALS['atRead'];
    $GLOBALS['memory'] = [];
    $GLOBALS['atRead'] = null;
    try { return $run(); } finally { $GLOBALS['memory'] = $mine; $GLOBALS['atRead'] = $hook; }
}

$settings = ['api_key' => 'fixture', 'api_base_url' => 'https://service.invalid', 'source_language' => 'de',
    'target_languages' => ['en'], 'target_language_generations' => ['en' => 'generation-1']];
$config = new class extends Options {
    public function getRoutingMode(): string { return 'SUBDIRECTORY'; }
    public function isEnabled(): bool { return true; }
    public function getDomainMappings(): array { return []; }
    public function getUrlSlugMappings(): array { return []; }
    public function getSourceLanguage(): string { return 'de'; }
    public function getTargetLanguages(): array { return get_option(self::OPTION_KEY)['target_languages']; }
    public function getApiKey(): string { return 'fixture'; }
    public function getApiBaseUrl(): string { return 'https://service.invalid'; }
};
$identity = Client::configurationIdentityFor('fixture', 'https://service.invalid');
$sync = new SettingsSync($config, new Client($config));
$apply = new ReflectionMethod($sync, 'applyCacheInvalidations');
if (PHP_VERSION_ID < 80100) $apply->setAccessible(true);
$run = static function (array $entry, string $cursor) use ($apply, $sync, $identity, &$cron): bool {
    $cron = true;
    try {
        return elsewhere(static fn() => $apply->invoke($sync, ['cacheInvalidations' => ['entries' => [$entry]]], $identity, $cursor));
    } finally { $cron = false; }
};

$key = static fn(string $text): string => sha1('de|en|' . $text);
$source = $order = [];
for ($i = 0; $i < 36; $i++) $source[] = "Neutraler Absatz $i.";
// 39 uses of 36 texts.
$order = array_merge(range(0, 35), [0, 5, 35]);
$version = static fn(string $name): array => array_map(static fn($i) => "$name paragraph $i.", array_keys($source));
$receiptOf = static fn(string $id, array $texts): string => $id . ':39:' . TranslationEditions::checksum(
    array_map(static fn($i) => [$key($source[$i]), $texts[$i]], $order));
$offer = static function (string $id, array $texts, ?array $open = null) use ($source, $order, $key, $receiptOf): array {
    return ['open' => $open ?? [$id], 'copy' => ['version' => 1, 'id' => $id, 'previous' => null, 'path' => '/en/article/',
        'generation' => 'generation-1', 'order' => $order, 'count' => 39, 'checksum' => substr($receiptOf($id, $texts), -64),
        'members' => array_map(static fn($text, $value) => ['cacheKey' => $key($text), 'text' => $value], $source, $texts)]];
};
$switch = static function (int $event, array $texts, ?string $edition, ?array $from = null, string $path = '/en/article/') use ($source, $key): array {
    $members = array_map(static fn($text, $value) => ['cacheKey' => $key($text), 'value' => $value], $from ?? $source, $texts);
    $receipt = hash('sha256', "event $event");
    $parts = [];
    foreach (array_chunk($members, 16) as $index => $chunk) {
        $parts[] = hash('sha256', json_encode([(string) $event, $path, $receipt, 'generation-1', count($members), $index,
            array_map(static fn($m) => [$m['cacheKey'], hash('sha256', $m['value'])], $chunk)], JSON_UNESCAPED_SLASHES));
    }
    return ['id' => (string) $event, 'targetLang' => 'en', 'cacheKey' => sha1('page'), 'urlPath' => $path,
        'block' => ['version' => 2, 'sourceLang' => 'de', 'receipt' => $receipt, 'generation' => 'generation-1',
            'count' => count($members), 'members' => $members, 'parts' => $parts]
            + ($edition === null ? [] : ['edition' => $edition, 'otherPaths' => ['/en/other/', '/wrong', 7]])];
};
$foreign = static function () use ($identity): void {
    $blocks = [];
    for ($i = 0; $i < 33; $i++) $blocks[sha1("other group $i")] = base64_encode("Other $i");
    update_option(CURSOR, ['identity' => $identity, 'cursor' => '1', 'blocks' => $blocks, 'blockEpoch' => 0,
        'blockGeneration' => 'generation-1', 'blockReceipt' => hash('sha256', 'other'), 'fence' => []]);
    update_option(Client::BLOCK_OWNER, $identity);
};
$reset = static function (?array $texts) use (&$db, &$memory, &$atRead, &$filters, $settings, $source): void {
    $db = $memory = $filters = [];
    $atRead = null;
    update_option(Options::OPTION_KEY, $settings);
    update_option('deepglot_chain_installation', UUID);
    if ($texts) (new TranslationCache())->setMany(array_combine($source, $texts), 'de', 'en');
    $memory = [];
};
/** Values in page order. Missing ones are left out. */
$ordered = static fn(array $hits): array => array_values(array_filter(array_map(static fn($text) => $hits[$text] ?? null, $source)));
$read = static fn(): array => elsewhere(static fn() => $ordered((new TranslationCache())->getMany($source, 'de', 'en')));
$accept = static fn(array $data): bool => elsewhere(static fn() => TranslationEditions::accept($data));
$receipts = static fn(): string => elsewhere(static fn() => TranslationEditions::receipts(TranslationChain::instance()));
$edit = static fn(int $event, string $text, ?string $value): array => ['id' => (string) $event, 'targetLang' => 'en', 'cacheKey' => $key($text)]
    + ($value === null ? [] : ['replacement' => ['sourceLang' => 'de', 'value' => $value, 'paths' => ['/en/article/']]]);
[$old, $a, $b] = [$version('Old'), $version('A'), $version('B')];
[$idA, $idB] = [hash('sha256', 'A'), hash('sha256', 'B')];
$file = WP_ROCKET_CACHE_PATH . '/example.invalid/en/article/index-https.html';
$other = WP_ROCKET_CACHE_PATH . '/example.invalid/en/other/index-https.html';

try {
    mkdir(dirname($file), 0700, true);
    mkdir(dirname($other), 0700, true);

    // Same example as in the service (src/lib/translation-edition.test.ts).
    [$one, $two] = [[str_repeat('a', 40), ' Grüße'], [str_repeat('b', 40), 'Öl']];
    $sum = TranslationEditions::checksum([$one, $two, $one]);
    checkEdition($sum === '0c4c7d2ef9c730068e2b43107061e882ec946a387e24c9cfef28e95b92d689d5', 'Checksum differs from the service');
    foreach ([[$one, $two], [$two, $one, $one], [$one, [$two[0], 'Ö'], $one], [$one, [$two[0], "O\u{308}l"], $one],
        [[$one[0], 'Grüße'], $two, $one]] as $changed) {
        checkEdition(TranslationEditions::checksum($changed) !== $sum, 'Checksum misses a change');
    }

    // A render of 39 uses stops before the 19th single value. Meanwhile the
    // article becomes a group for the first time. The service is unreachable.
    foreach ([false, true] as $groups) {
        foreach ([null, $idA] as $edition) {
            $reset($old);
            if ($groups) $foreign();
            $memory = [];
            $label = ($groups ? 'with' : 'without') . ' other groups, ' . ($edition ? 'edition' : 'plain group');
            file_put_contents($file, 'old page');
            $values = $stopped = 0;
            $atRead = static function (string $name) use (&$values, &$stopped, &$atRead, $run, $switch, $a, $edition, $groups, $label) {
                if (strpos($name, 'dgv1_') !== 0 || ++$values !== 19) return;
                $atRead = null;
                $stopped++;
                checkEdition($run($switch(2, $a, $edition), $groups ? '1' : '0'), "$label: switch failed");
            };
            $page = $ordered((new TranslationCache())->getMany($source, 'de', 'en'));
            checkEdition($stopped === 1, "$label: fixture did not stop");
            checkEdition(count($page) === 36 && ($page === $a || $page === $old), "$label: mixed page");
            foreach ($filters as $filter) checkEdition($filter(true) === false, "$label: old render may replace the new page copy");
            checkEdition(!file_exists($file) && $read() === $a, "$label: new requests differ from A");
            checkEdition((new TranslationCache())->set($source[30], 'de', 'en', $old[30]) === false && $read() === $a,
                "$label: old value written back");
        }
    }
    checkEdition($requests === [], 'A render used the service');

    // Effort: a complete page needs no additional query, an incomplete one a fixed number.
    $reads = [];
    foreach (['readMany', 'getMany'] as $name) {
        $method = new ReflectionMethod(TranslationCache::class, $name);
        if (PHP_VERSION_ID < 80100) $method->setAccessible(true);
        foreach (['complete' => $source, 'new text' => array_merge($source, ['Neu.'])] as $kind => $texts) {
            $reads[$kind][] = elsewhere(static function () use ($method, $texts, $wpdb) {
                $wpdb->reads = 0;
                $method->invoke(new TranslationCache(), $texts, 'de', 'en');
                return $wpdb->reads;
            });
        }
    }
    checkEdition($reads['complete'][0] === $reads['complete'][1], 'A complete page reads more than before');
    checkEdition($reads['new text'][1] - $reads['new text'][0] <= 2, 'A page with new texts reads too much');

    // The same for a page of single values, without and with groups of other pages. Without a
    // position one more query makes sure that no selection exists: then the position would be lost.
    foreach ([42, 40] as $groups => $limit) {
        $reset($old);
        if ($groups) $foreign();
        elsewhere(static function () use ($wpdb, $source, $limit) {
            $wpdb->reads = 0;
            checkEdition(count((new TranslationCache())->getMany($source, 'de', 'en')) === 36, 'Page incomplete');
            checkEdition($wpdb->reads <= $limit, "A complete page reads {$wpdb->reads} times");
        });
    }

    // Each stored copy has its own receipt. Nothing is visible before the event.
    $reset($old);
    checkEdition($receipts() === '', 'Receipt without a copy');
    checkEdition($accept($offer($idA, $a)) && $accept($offer($idB, $b, [$idA, $idB])), 'Copies not stored');
    $both = $receiptOf($idA, $a) . ',' . $receiptOf($idB, $b);
    checkEdition($receipts() === $both && $read() === $old, 'Receipts wrong or copy visible');
    checkEdition(!$accept($offer($idA, $a, [$idA, $idB])), 'Known copy stored again');
    checkEdition(elsewhere(static fn() => TranslationEditions::receipts(hash('sha256', 'other')) ) === '', 'Receipt of another installation');
    $site = 'https://copy.invalid';
    checkEdition($receipts() === '', 'A copied database confirms editions');
    $site = 'https://example.invalid';
    $good = $db["deepglot_edition_$idA"];
    foreach ([str_replace('A paragraph 7.', 'A paragraph 8.', $good), substr($good, 0, -9), null] as $damaged) {
        $db["deepglot_edition_$idA"] = $damaged;
        checkEdition($receipts() === $receiptOf($idB, $b), 'Damaged or lost copy confirmed');
    }
    checkEdition($accept($offer($idA, $a, [$idA, $idB])), 'Lost copy not repaired');
    $wrong = $offer($idA, $a);
    $wrong['copy']['members'][3]['text'] = 'Changed';
    $reset($old);
    checkEdition(!$accept($wrong) && $receipts() === '', 'Wrong checksum accepted');
    $wrong = $offer($idA, $a);
    $wrong['copy']['generation'] = 'generation-0';
    checkEdition(!$accept($wrong), 'Other language generation accepted');
    $failOption = 'deepglot_edition_';
    checkEdition(!$accept($offer($idA, $a)) && $receipts() === '', 'Unwritten copy confirmed');
    $failOption = null;

    // The regular poll stores a copy and confirms it with the next request.
    $service = static fn($url) => ['body' => json_encode(['cacheInvalidations' => ['entries' => [], 'hasMore' => false]]
        + (strpos($url, $idA) === false ? ['editions' => $offer($idA, $a)] : []))];
    $requests = [];
    elsewhere(static fn() => $sync->drainCacheInvalidationsInBackground($identity));
    checkEdition(count($requests) === 2 && strpos($requests[0], '&edition_receipts=&') === false
        && strpos($requests[1], 'edition_receipts=' . rawurlencode($receiptOf($idA, $a))) !== false, 'Copy not confirmed with the next poll');
    $service = static function () { throw new RuntimeException('The service is unreachable'); };
    $requests = [];

    // A becomes visible with its event, and all affected page copies are removed.
    checkEdition($accept($offer($idB, $b, [$idA, $idB])), 'B not stored');
    file_put_contents($file, 'old page');
    file_put_contents($other, 'old page');
    checkEdition($run($switch(2, $a, $idA), '0') && $read() === $a, 'A not selected');
    checkEdition(!file_exists($file) && !file_exists($other), 'Old page copy left');
    $state = $db;

    // Loss of the regular storage: each time complete A, without the service.
    $loss = [
        'selection lost' => static function () use (&$db) { unset($db[CURSOR]); },
        'selection unreadable' => static function () use (&$db) { $db[CURSOR] = 'unreadable'; },
        'group pages damaged' => static function () use (&$db) {
            $record = unserialize($db[CURSOR]);
            $record['blocks'] = ['pages' => array_fill_keys(str_split('0123456789abcdef'), ['slot' => 0, 'count' => 1, 'hash' => 'damaged'])];
            $db[CURSOR] = serialize($record);
        },
        'one text lost' => static function () use (&$db, $key, $source) {
            $record = unserialize($db[CURSOR]);
            unset($record['blocks'][$key($source[4])]);
            $db[CURSOR] = serialize($record);
        },
        'everything but the copies lost' => static function () use (&$db) {
            foreach (array_keys($db) as $name) {
                if (!preg_match('/^deepglot_(edition_|active_editions|chain_installation)/', $name) && $name !== Options::OPTION_KEY) unset($db[$name]);
            }
        },
    ];
    foreach ($loss as $label => $break) {
        $db = $state;
        $break();
        checkEdition($read() === $a, "$label: not complete A");
        $first = elsewhere(static fn() => (new TranslationCache())->getMany(array_merge($source, ['Neu.']), 'de', 'en'));
        checkEdition($ordered($first) === $a && !isset($first['Neu.']), "$label: unknown text changed the page");
    }
    checkEdition($requests === [], 'Recovery used the service');
    // Old single values reappear, for example from a partly restored database.
    foreach ([[1, true], [36, false]] as [$number, $ownerLost]) {
        $db = $state;
        unset($db[CURSOR], $db['deepglot_switch_tokens']);
        if ($ownerLost) unset($db[Client::BLOCK_OWNER]);
        elsewhere(static fn() => (new TranslationCache())->setMany(
            array_slice(array_combine($source, $old), 0, $number, true), 'de', 'en'));
        checkEdition($read() === $a, "$number old single values shown");
    }
    // The fallback belongs to this site and language generation only.
    $db = $state;
    unset($db[CURSOR]);
    $site = 'https://copy.invalid';
    checkEdition($read() === [], 'A copied database shows the edition');
    $site = 'https://example.invalid';
    $db["deepglot_edition_$idA"] = substr($db["deepglot_edition_$idA"], 0, -5);
    // The copy of the position still holds all texts of A (#503).
    $db["deepglot_edition_$idA"] = str_replace('A paragraph', 'Damaged paragraph', $db["deepglot_edition_$idA"]);
    checkEdition($read() === $a, 'The copy of the position does not replace a damaged edition');
    unset($db['deepglot_cache_position_copy']);
    checkEdition($read() === [], 'A damaged copy was shown');

    // A failed write leaves one complete version, and the retry completes the switch.
    // Without the durable selection nothing becomes visible.
    foreach ([ACTIVE, 'deepglot_switch_tokens', Client::BLOCK_OWNER] as $failOption) {
        $reset($old);
        $accept($offer($idA, $a));
        checkEdition(!$run($switch(2, $a, $idA), '0')
            && $read() === ($failOption === 'deepglot_switch_tokens' ? $a : $old), "$failOption: interrupted switch is not complete");
        $failOption = null;
        checkEdition($run($switch(2, $a, $idA), '0') && $read() === $a && isset($db[ACTIVE]), 'Retry failed');
    }

    // The process ends before each single write of a switch, and storage is
    // damaged afterwards. An edition that was visible once stays visible, a
    // selection that never was does not replace an intact older state.
    $crashes = 0;
    $big = static function () use ($identity): void {
        $blocks = $pages = [];
        for ($i = 0; $i < 605; $i++) $blocks[sha1("other group $i")] = base64_encode(str_repeat("Other $i. ", 90));
        foreach ($blocks as $digest => $value) $pages[$digest[0]][$digest] = $value;
        foreach ($pages as $prefix => $items) {
            $json = json_encode($items, JSON_UNESCAPED_SLASHES);
            update_option("deepglot_group_{$prefix}_0_0", $json);
            $pages[$prefix] = ['slot' => 0, 'count' => 1, 'hash' => hash('sha256', $json)];
        }
        update_option(CURSOR, ['identity' => $identity, 'cursor' => '1', 'blocks' => ['pages' => $pages], 'blockEpoch' => 0,
            'blockGeneration' => 'generation-1', 'blockReceipt' => hash('sha256', 'other'), 'fence' => []]);
        update_option(Client::BLOCK_OWNER, $identity);
    };
    $damages = [
        'position lost' => static function () use (&$db) { unset($db[CURSOR]); },
        'position unreadable' => static function () use (&$db) { $db[CURSOR] = 'unreadable'; },
        'group page damaged' => static function () use (&$db, $key, $source) {
            $pages = unserialize($db[CURSOR] ?? 'a:0:{}')['blocks']['pages'] ?? [];
            $prefix = $key($source[0])[0];
            if (isset($pages[$prefix])) $db["deepglot_group_{$prefix}_{$pages[$prefix]['slot']}_0"] = 'damaged';
        },
    ];
    foreach (['none' => null, 'some' => $foreign, 'large' => $big] as $others => $prepare) {
        foreach (['single values', 'group', 'edition'] as $start) {
            $reset($old);
            if ($prepare) $prepare();
            $cursor = $prepare ? 1 : 0;
            [$from, $to, $id] = $start === 'edition' ? [$a, $b, $idB] : [$old, $a, $idA];
            if ($start === 'edition') $accept($offer($idA, $a, [$idA, $idB]));
            $accept($offer($id, $to, [$idA, $idB]));
            if ($start !== 'single values') {
                checkEdition($run($switch(++$cursor, $from, $start === 'edition' ? $idA : null), (string) $cursor - 1), 'Start failed');
            }
            $event = $switch($cursor + 1, $to, $id);
            $begin = $db;
            $seen = [];
            for ($stop = 1; ; $stop++) {
                $db = $begin;
                file_put_contents($file, 'old page');
                touch($file, time() - 60);
                $writes = 0;
                $ended = null;
                $atWrite = static function (string $name) use (&$writes, &$ended, $stop) {
                    if (++$writes === $stop) throw new DomainException($ended = $name);
                };
                try { $done = $run($event, (string) $cursor); } catch (DomainException $error) {} finally { $atWrite = null; }
                $label = "$others other groups, $start, " . ($ended ? "ended before write $stop ($ended)" : 'finished');
                $kept = $db;
                $shown = $read();
                checkEdition($shown === $from || $shown === $to, "$label: page is not complete");
                $visible = $shown === $to;
                $seen[] = $visible;
                checkEdition(!$visible || !is_file($file), "$label: old page copy beside the new text");
                foreach ($damages as $damage => $break) {
                    $db = $kept;
                    $break();
                    $after = $read();
                    $crashes++;
                    if ($visible) checkEdition($after === $to, "$label, $damage: the visible edition is gone");
                    // Never seen: the earlier version, what is left of it, or the new one, but no mixture.
                    else checkEdition($after === $to ? !is_file($file) : array_diff($after, $from) === [], "$label, $damage: mixed page");
                    if ($start === 'edition') checkEdition(count($after) === 36, "$label, $damage: incomplete page");
                }
                $db = $kept;
                if (!$ended) break;
                checkEdition(!$visible || !isset(unserialize($db[CURSOR] ?? 'a:0:{}')['switching']), "$label: visible too early");
                if (!$visible) {
                    // Neither a missing copy nor a new key may bring it up.
                    unset($db["deepglot_edition_$id"]);
                    checkEdition($read() === $from, "$label: an intact page depends on the new copy");
                    $db = $kept;
                    elsewhere(static fn() => update_option(Options::OPTION_KEY, ['api_key' => 'renewed'] + $settings));
                    checkEdition(!array_intersect($read(), $to), "$label: a new key selects the edition");
                    $db = $kept;
                    // The service withdraws the event: the edition must not appear later on its own.
                    elsewhere(static fn() => $apply->invoke($sync, ['cacheInvalidations' => ['entries' => []]], $identity, (string) $cursor));
                    checkEdition($read() === $from, "$label: withdrawn switch changed the page");
                    unset($db[CURSOR]);
                    checkEdition(!array_intersect($read(), $to), "$label: withdrawn edition appears after a loss");
                    $db = $kept;
                }
                checkEdition($run($event, (string) $cursor) && $read() === $to && !is_file($file), "$label: retry failed");
                checkEdition(strpos($db[ACTIVE], '"before"') === false && !isset(unserialize($db[CURSOR])['selected']), "$label: switch not settled");
            }
            checkEdition($done && $visible && in_array(false, $seen, true), "$others other groups, $start: switch failed");
            $sorted = $seen;
            sort($sorted);
            checkEdition($sorted === $seen, "$others other groups, $start: visible edition disappeared again");
        }
    }
    checkEdition($requests === [], 'An interrupted switch used the service');

    // Another event arrives instead of the interrupted one: the selection is dropped.
    $reset($old);
    $foreign();
    $accept($offer($idA, $a));
    $atWrite = static function (string $name) use (&$atWrite) {
        // The process ends between the durable selection and the visible commit.
        if ($name !== CURSOR || !isset($GLOBALS['db'][ACTIVE])) return;
        $atWrite = null;
        throw new DomainException('ended');
    };
    try { $run($switch(2, $a, $idA), '1'); } catch (DomainException $error) {}
    $atWrite = null;
    checkEdition(isset($db[ACTIVE]) && $read() === $old, 'Undecided selection is visible');
    checkEdition($run($edit(2, sha1('unrelated'), null), '1') && $read() === $old, 'Another event failed');
    unset($db[CURSOR]);
    checkEdition(!array_intersect($read(), $a), 'Another event activated the undecided selection');

    // The commit that would make the edition visible fails, also on the first
    // event of a site and if the process ends before the selection is dropped.
    foreach ([false, true] as $groups) {
        foreach ([false, true] as $ends) {
            $reset($old);
            if ($groups) $foreign();
            $accept($offer($idA, $a));
            $failVisible = true;
            $selected = 0;
            if ($ends) $atWrite = static function (string $name) use (&$selected) {
                if ($name === ACTIVE && ++$selected === 2) throw new DomainException('ended');
            };
            try { checkEdition(!$run($switch(2, $a, $idA), $groups ? '1' : '0'), 'Failed commit reported as done'); }
            catch (DomainException $error) {}
            $atWrite = null;
            $failVisible = false;
            checkEdition($read() === $old, 'Failed commit changed the page');
            if ($ends) {
                checkEdition($selected === 2 && isset(unserialize($db[CURSOR])['switching']), 'Rocket may store pages before the selection is dropped');
                elsewhere(static fn() => $apply->invoke($sync, ['cacheInvalidations' => ['entries' => []]], $identity, $groups ? '1' : '0'));
            }
            unset($db[CURSOR]);
            checkEdition(!array_intersect($read(), $a), 'An edition that was never visible appears after a loss');
        }
    }

    // The position is lost. While a request renders A from its copy, the feed
    // delivers B, but that switch ends before B is visible. Old single values
    // are back, so the page has no gap that would make it read again.
    $db = $state;
    unset($db[CURSOR], $db['deepglot_switch_tokens'], $db['deepglot_cache_position_copy']);
    elsewhere(static fn() => (new TranslationCache())->setMany(array_combine($source, $old), 'de', 'en'));
    $memory = [];
    $atRead = static function (string $name) use (&$atRead, &$atWrite, &$db, $run, $switch, $b, $idB) {
        if (strpos($name, 'dgv1_') !== 0) return;
        $atRead = null;
        $atWrite = static function (string $name) use (&$db) {
            if ($name === CURSOR && strpos($db[ACTIVE], '"before"') !== false) throw new DomainException('ended');
        };
        try { $run($switch(3, $b, $idB), '0'); } catch (DomainException $error) {}
        $atWrite = null;
    };
    $page = $ordered((new TranslationCache())->getMany($source, 'de', 'en'));
    checkEdition(strpos($db[ACTIVE], '"before"') !== false && $page === $a, 'A running request shows B too early');

    // B is interrupted right before it becomes visible, and the service
    // withdraws both. The copy of the visible A must stay.
    $db = $state;
    $atWrite = static function (string $name) use (&$db) {
        if ($name === CURSOR && strpos($db[ACTIVE], '"before"') !== false) throw new DomainException('ended');
    };
    try { $run($switch(3, $b, $idB), '2'); } catch (DomainException $error) {}
    $atWrite = null;
    checkEdition(strpos($db[ACTIVE], '"before"') !== false, 'Fixture was not interrupted');
    $accept(['open' => []]);
    $record = unserialize($db[CURSOR]);
    unset($record['blocks'][$key($source[4])]);
    $db[CURSOR] = serialize($record);
    checkEdition($read() === $a, 'The copy of the visible edition was removed');

    // Later manual corrections survive the loss, and so does a withdrawn text.
    $db = $state;
    $fixed = $a;
    $fixed[6] = 'Corrected by hand.';
    checkEdition($run($edit(3, $source[6], $fixed[6]), '2') && $read() === $fixed, 'Correction not visible');
    unset($db[CURSOR]);
    checkEdition($read() === $fixed, 'Correction lost with the storage');
    $db = $state;
    checkEdition($run($edit(3, $source[6], null), '2'), 'Withdrawal failed');
    $left = $a;
    unset($left[6]);
    checkEdition($read() === array_values($left), 'Withdrawn text shown');

    // The feed is replayed from the start: no older state in between.
    $db = $state;
    $run($edit(3, $source[6], $fixed[6]), '2');
    checkEdition($run($switch(4, $b, $idB), '3') && $read() === $b, 'B not selected');
    $final = $b;
    $final[1] = 'Corrected in B.';
    checkEdition($run($edit(5, $source[1], $final[1]), '4') && $read() === $final, 'Correction of B failed');
    unset($db[CURSOR]);
    checkEdition(!$run($switch(2, $a, $idA), '0') && $read() === $final, 'A lost position counts as a new installation although its copy exists');
    unset($db['deepglot_cache_position_copy']);
    foreach ([[$switch(2, $a, $idA), '0'], [$edit(3, $source[6], $fixed[6]), '2'], [$switch(4, $b, $idB), '3'],
        [$edit(5, $source[1], $final[1]), '4']] as [$event, $cursor]) {
        checkEdition($run($event, $cursor), "Replay after $cursor failed");
        checkEdition($read() === $final, "Replay after $cursor shows an older state");
    }
    checkEdition(!isset(unserialize($db[CURSOR])['replay']), 'Replay never ends');

    // The copy of B is lost, too: the replay must not show A again meanwhile.
    unset($db[CURSOR], $db['deepglot_cache_position_copy'], $db["deepglot_edition_$idB"]);
    checkEdition($run($switch(2, $a, $idA), '0'), 'Replay without the copy failed');
    checkEdition($read() === [$final[1]], 'A replaced edition is shown while the copy of B is missing');

    // Matrix: every order of up to four events on two pages that share a
    // text. Whatever is lost afterwards, and at every step of the replay with
    // or without the values of single edits, the latest event decides.
    $pages = ['/en/one/' => ['T0', 'T1', 'Shared'], '/en/two/' => ['Shared', 'T3', 'T4']];
    $make = static function (string $kind, int $event) use ($pages, $switch, $edit, $offer, $key): array {
        if ($kind === 'edit' || $kind === 'withdraw') {
            $value = $kind === 'edit' ? "Edit $event" : null;
            return [$edit($event, 'Shared', $value), ['Shared' => $value], null];
        }
        $path = $kind === 'one' ? '/en/one/' : '/en/two/';
        $texts = array_map(static fn($text) => "$text at $event", $pages[$path]);
        $id = $kind === 'group' ? null : hash('sha256', "$kind $event");
        $copy = $id === null ? null : ['open' => [$id], 'copy' => ['version' => 1, 'id' => $id, 'path' => $path,
            'generation' => 'generation-1', 'order' => [0, 1, 2], 'count' => 3, 'members' => array_map(
                static fn($text, $value) => ['cacheKey' => $key($text), 'text' => $value], $pages[$path], $texts),
            'checksum' => TranslationEditions::checksum(array_map(static fn($text, $value) => [$key($text), $value], $pages[$path], $texts))]];
        return [$switch($event, $texts, $id, $pages[$path], $path), array_combine($pages[$path], $texts), $copy];
    };
    $orders = [['one']];
    for ($length = 1, $all = $orders; $length < 4; $length++) {
        $orders = array_merge(...array_map(static fn($order) => array_map(static fn($kind) => array_merge($order, [$kind]),
            ['one', 'two', 'group', 'edit', 'withdraw']), $orders));
        $all = array_merge($all, $orders);
    }
    $matrix = 0;
    foreach ($all as $order) {
        $reset(null);
        $expected = $events = $covered = [];
        $label = implode(' ', $order);
        $show = static fn(string $path): array => elsewhere(static fn() => (new TranslationCache())->getMany($pages[$path], 'de', 'en'));
        // Texts that were never part of an edition have no local copy.
        $verify = static function (string $when, bool $lost) use (&$expected, &$covered, &$matrix, $pages, $show, $label): void {
            foreach ($pages as $path => $texts) {
                $shown = $show($path);
                foreach ($texts as $text) {
                    if ($lost && !isset($covered[$text])) continue;
                    $matrix++;
                    checkEdition(($shown[$text] ?? null) === ($expected[$text] ?? null), "$label, $when: $text shows "
                        . var_export($shown[$text] ?? null, true) . ' instead of ' . var_export($expected[$text] ?? null, true));
                }
            }
        };
        foreach ($order as $i => $kind) {
            [$event, $changes, $copy] = $make($kind, $i + 1);
            if ($copy) {
                $copy['open'] = array_merge($copy['open'], array_column($db ? (unserialize($db[ACTIVE] ?? 'a:0:{}')) : [], 'id'));
                checkEdition($accept($copy), "$label: copy not stored");
                $covered += $changes;
            }
            checkEdition($run($event, (string) $i), "$label: event failed");
            $expected = $changes + $expected;
            $events[] = $event;
            $verify("after event $i", false);
        }
        $kept = $db;
        foreach (['selection', 'one text', 'all but the copies'] as $lost) {
            foreach ([true, false] as $withValues) {
                $db = $kept;
                if ($lost === 'one text') {
                    $record = unserialize($db[CURSOR]);
                    unset($record['blocks'][$key('T0')]);
                    $db[CURSOR] = serialize($record);
                    $verify('one text lost', true);
                    break;
                }
                foreach (array_keys($db) as $name) {
                    if ($name === CURSOR || ($lost !== 'selection' && !preg_match('/^deepglot_(edition|active|chain|settings)/', $name)
                        && $name !== Options::OPTION_KEY)) unset($db[$name]);
                }
                $verify("$lost lost", true);
                // The feed starts again only if the copy of the position is gone as well.
                unset($db['deepglot_cache_position_copy']);
                foreach ($events as $i => $event) {
                    if (!$withValues) unset($event['replacement']);
                    checkEdition($run($event, (string) $i), "$label, $lost lost: replay failed");
                    $verify("$lost lost, replayed to $i", true);
                }
            }
        }
    }

    // The service is asked for the state that is shown, not for the position of a replay.
    $db = $kept;
    unset($db[CURSOR]);
    $service = static fn($url, $args) => ['body' => '{"from_words":[],"to_words":[]}'];
    $asked = static function () use ($config) { elsewhere(static fn() => (new Client($config))->translate(['Neu.'], 'de', 'en')); return end($GLOBALS['headers'])['X-Deepglot-Cursor'] ?? null; };
    checkEdition($asked() === (string) unserialize($kept[ACTIVE])['/en/one/']['last'], 'A page asks for texts of an older state');
    $service = static function () { throw new RuntimeException('The service is unreachable'); };
    $requests = [];

    // English is paused while a correction arrives, and a new key is used for the same project.
    $db = $state;
    $paused = $settings;
    $paused['target_languages'] = $paused['target_language_generations'] = [];
    elsewhere(static fn() => update_option(Options::OPTION_KEY, $paused));
    $run($edit(3, $source[6], $fixed[6]), '2');
    elsewhere(static fn() => update_option(Options::OPTION_KEY, $settings));
    unset($db[CURSOR]);
    checkEdition($read() === $fixed, 'Correction during a pause lost');
    elsewhere(static fn() => update_option(Options::OPTION_KEY, ['api_key' => 'renewed'] + $settings));
    checkEdition($read() === $fixed, 'A new key loses the edition');

    // A row is lost, but a shared object cache still knows it.
    $db = $state;
    $memory = [];
    foreach (["deepglot_edition_$idA", ACTIVE, 'deepglot_switch_tokens'] as $name) get_option($name);
    unset($db["deepglot_edition_$idA"]);
    checkEdition(TranslationEditions::accept($offer($idA, $a, [$idA, $idB])) && isset($db["deepglot_edition_$idA"]), 'Lost copy cannot be repaired');
    unset($db[ACTIVE], $db['deepglot_switch_tokens']);
    checkEdition($apply->invoke($sync, ['cacheInvalidations' => ['entries' => [$switch(3, $b, $idB)]]], $identity, '2')
        && isset($db[ACTIVE]), 'Lost row stops the feed');

    // Editions that are only kept for display do not displace a new one.
    $reset($old);
    $open = [];
    for ($i = 1; $i <= 25; $i++) {
        $id = hash('sha256', "many $i");
        $copy = $offer($id, $a, [$id]);
        checkEdition($accept($copy) && strpos($receipts(), $receiptOf($id, $a)) !== false, "Copy $i cannot be confirmed");
        checkEdition(!$accept($copy), "Copy $i is stored again");
        checkEdition($run($switch($i, $a, $id, null, "/en/page-$i/"), (string) ($i - 1)), "Page $i failed");
    }
    checkEdition(count(explode(',', $receipts())) === 24, 'Too many receipts for the service');

    // A stored B alone never replaces A. A withdrawn copy is removed, the visible one stays.
    $db = $state;
    unset($db[CURSOR]);
    checkEdition($read() === $a, 'B became visible by itself');
    $accept(['open' => []]);
    checkEdition(!isset($db["deepglot_edition_$idB"]) && isset($db["deepglot_edition_$idA"]) && $read() === $a, 'Clean-up wrong');
    checkEdition($requests === [], 'The service was used');
} finally {
    foreach ([$file, $other] as $path) {
        if (is_file($path)) unlink($path);
        for ($dir = dirname($path); strpos($dir, WP_ROCKET_CACHE_PATH) === 0 && @rmdir($dir); $dir = dirname($dir)) {}
    }
}
echo "TranslationEditionTest: OK ($matrix matrix checks, $crashes losses after an interruption; " . 'reads per page before/after: complete ' . implode('/', $reads['complete'])
    . ', one new text ' . implode('/', $reads['new text']) . ")\n";
