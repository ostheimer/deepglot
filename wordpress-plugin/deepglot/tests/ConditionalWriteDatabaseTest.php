<?php
/**
 * Issue #510: the conditional write on a real database. All other tests only
 * emulate it. Needs DEEPGLOT_TEST_MYSQL=user:password@host/database, which CI
 * sets. Two tables of its own are created and removed.
 */

use Deepglot\Support\TranslationBlocks;

$server = getenv('DEEPGLOT_TEST_MYSQL');
if (!$server) {
    echo "ConditionalWriteDatabaseTest: SKIPPED (no DEEPGLOT_TEST_MYSQL)\n";
    return;
}

require_once __DIR__ . '/../includes/Autoloader.php';
(new Deepglot\Autoloader(__DIR__ . '/../includes'))->register();
define('DAY_IN_SECONDS', 86400);
const CURSOR = 'deepglot_url_cache_invalidation_cursor';
const COPY = TranslationBlocks::COPY;

function checkWrite($ok, $message) { if (!$ok) throw new RuntimeException($message); }

/** The part of wpdb the write uses, on a real connection. */
final class MysqlDb
{
    public string $options = '';
    public string $last_error = '';
    public string $written = '';
    public mysqli $link;
    public mysqli $dbh;
    public function __construct(string $server)
    {
        preg_match('~^([^:]+):([^@]*)@([^/]+)/(\w+)$~', $server, $part);
        mysqli_report(MYSQLI_REPORT_OFF);
        $this->link = new mysqli($part[3], $part[1], $part[2], $part[4]);
        checkWrite(!$this->link->connect_error, (string) $this->link->connect_error);
        $this->dbh = $this->link;
        $this->link->set_charset('utf8mb4');
        $this->run('SET SESSION innodb_lock_wait_timeout = 1');
    }
    public function run(string $sql)
    {
        $result = $this->link->query($sql);
        $this->last_error = $this->link->error;
        return $result;
    }
    public function prepare($sql, ...$values)
    {
        return preg_replace_callback('/%s/', function () use (&$values) {
            return "'" . $this->link->real_escape_string(array_shift($values)) . "'";
        }, $sql);
    }
    public function get_var($sql) { $row = $this->run($sql)->fetch_row(); return $row ? $row[0] : null; }
    public function query($sql) { $this->written = $sql; return $this->run($sql) === false ? false : $this->link->affected_rows; }
}
$wpdb = new MysqlDb($server);
$other = new MysqlDb($server);
$fallbacks = 0;

function maybe_serialize($value) { return is_array($value) ? serialize($value) : $value; }
function maybe_unserialize($value) { return is_string($value) && strpos($value, 'a:') === 0 ? unserialize($value) : $value; }
function get_option($name, $default = false)
{
    global $wpdb;
    $value = $wpdb->get_var($wpdb->prepare("SELECT option_value FROM {$wpdb->options} WHERE option_name = %s", $name));
    return $value === null ? $default : maybe_unserialize($value);
}
/** Only for a database that does not know the statement. */
function update_option($name, $value, $autoload = null) { $GLOBALS['fallbacks']++; return false; }

$store = static function (string $name, $value) use ($other): void {
    $other->run($value === null ? $other->prepare("DELETE FROM {$other->options} WHERE option_name = %s", $name)
        : $other->prepare("REPLACE INTO {$other->options} (option_name, option_value, autoload) VALUES (%s, %s, 'no')", $name, maybe_serialize($value)));
    checkWrite($other->last_error === '', $other->last_error);
};
$early = ['identity' => 'Aa', 'cursor' => '100', 'switching' => true];
$late = ['cursor' => '101', 'selected' => 101] + $early;
$tricky = ['value' => "100 % %s %1\$s ' \" \\ \u{1F600} trailing "];

try {
    foreach (['InnoDB', 'MyISAM'] as $engine) {
        $wpdb->options = $other->options = "deepglot_conditional_write_$engine";
        $wpdb->run("DROP TABLE IF EXISTS {$wpdb->options}");
        // As WordPress creates it: comparisons ignore case and accents.
        $wpdb->run("CREATE TABLE {$wpdb->options} (option_id bigint(20) unsigned NOT NULL AUTO_INCREMENT, option_name varchar(191) NOT NULL DEFAULT '',
            option_value longtext NOT NULL, autoload varchar(20) NOT NULL DEFAULT 'yes', PRIMARY KEY (option_id), UNIQUE KEY option_name (option_name),
            KEY autoload (autoload)) ENGINE=$engine DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_520_ci");
        checkWrite($wpdb->last_error === '', $wpdb->last_error);

        foreach (['REPEATABLE READ', 'READ COMMITTED'] as $isolation) {
            foreach ([$wpdb, $other] as $connection) $connection->run("SET SESSION TRANSACTION ISOLATION LEVEL $isolation");
            $label = "$engine, $isolation";
            $write = static fn(array $value): bool => TranslationBlocks::write(COPY, $value, $early);

            foreach (['another row' => $late, 'no row' => null, 'the same row' => $early] as $before => $value) {
                $store(CURSOR, $early);
                $store(COPY, $value);
                checkWrite($write($early) && get_option(COPY) === $early, "$label, $before: not written although the position is intact: {$wpdb->last_error}");
            }
            checkWrite($wpdb->get_var($wpdb->prepare("SELECT autoload FROM {$wpdb->options} WHERE option_name = %s", COPY)) === 'no', "$label: autoloaded");
            checkWrite($write($tricky) && get_option(COPY) === $tricky, "$label: special characters");

            $different = ['missing' => null, 'later' => $late, 'other case' => ['identity' => 'aA'] + $early, 'accent' => ['identity' => 'Aà'] + $early];
            foreach ($different as $name => $position) {
                foreach ([$late, null] as $before) {
                    $store(CURSOR, $position);
                    $store(COPY, $before);
                    checkWrite(!$write($early) && get_option(COPY, null) === $before, "$label, position $name: the copy was taken back");
                }
            }
            // MySQL ignores spaces at the end in this collation.
            $store(COPY, $late);
            $store(CURSOR, serialize($early) . ' ');
            checkWrite(!$write($early) && get_option(COPY) === $late, "$label, position with a space: the copy was taken back");

            // As large as a position may become.
            $large = ['text' => str_repeat('0123456789abcdef', 65000)] + $early;
            $store(CURSOR, $large);
            checkWrite(TranslationBlocks::write(COPY, ['switching' => false] + $large, $large) && get_option(COPY) === ['switching' => false] + $large, "$label: large values");

            // Another connection is just removing the position while the statement begins: it waits, and then writes nothing.
            $store(CURSOR, $early);
            $write($early);
            $statement = $wpdb->written;
            $store(COPY, $late);
            $other->run($engine === 'InnoDB' ? 'START TRANSACTION' : "LOCK TABLES {$other->options} WRITE");
            $other->run($other->prepare("DELETE FROM {$other->options} WHERE option_name = %s", CURSOR));
            $wpdb->link->query($statement, MYSQLI_ASYNC);
            usleep(200000);
            $links = $errors = $rejects = [$wpdb->link];
            checkWrite(!mysqli_poll($links, $errors, $rejects, 0), "$label: the statement did not wait for the other connection");
            $other->run($engine === 'InnoDB' ? 'COMMIT' : 'UNLOCK TABLES');
            checkWrite($wpdb->link->reap_async_query() && $wpdb->link->affected_rows === 0 && get_option(COPY) === $late,
                "$label: the copy was taken back while the position was removed");

            if ($engine !== 'InnoDB') continue;
            // The other way round: until the statement has ended, nobody can remove the position it has compared.
            $store(CURSOR, $early);
            $wpdb->run('START TRANSACTION');
            checkWrite($wpdb->query($statement) === 2, "$label: not written within a transaction");
            checkWrite($other->run($other->prepare("DELETE FROM {$other->options} WHERE option_name = %s", CURSOR)) === false,
                "$label: the position was removed between check and write");
            $wpdb->run('COMMIT');

            // Busy is not unknown: nothing is written in another way.
            $store(COPY, $late);
            $other->run('START TRANSACTION');
            $other->run($other->prepare("DELETE FROM {$other->options} WHERE option_name = %s", CURSOR));
            $wpdb->run("SET SESSION lc_messages = 'de_DE'");
            checkWrite(!$write($early), "$label: written although the row was locked");
            $wpdb->run("SET SESSION lc_messages = 'en_US'");
            checkWrite(!$write($early), "$label: written although the row was locked, English message");
            $other->run('ROLLBACK');
            checkWrite(get_option(COPY) === $late, "$label: a refused write changed the copy");
        }
    }
    // Tables and connections of old installations. The position may contain any text a site uses.
    foreach (['latin1', 'utf8', 'utf8mb4'] as $column) {
        foreach (['utf8mb4', 'latin1'] as $charset) {
            $label = "table $column, connection $charset";
            $wpdb->options = $other->options = 'deepglot_conditional_write_InnoDB';
            foreach ([$wpdb, $other] as $connection) $connection->link->set_charset($charset);
            $wpdb->run("ALTER TABLE {$wpdb->options} CONVERT TO CHARACTER SET $column");
            checkWrite($wpdb->last_error === '', $wpdb->last_error);
            $german = ['text' => 'Größe „Übergang“ für é'] + $early;
            $store(CURSOR, $german);
            checkWrite(get_option(CURSOR) === $german, "$label: fixture");
            foreach ([$late, null] as $before) {
                $store(COPY, $before);
                checkWrite(TranslationBlocks::write(COPY, $german, $german) && get_option(COPY) === $german, "$label: never written {$wpdb->last_error}");
            }
            foreach (['größe „Übergang“ für é', 'Größe „Übergang“ für è', 'Grösse „Übergang“ für é'] as $text) {
                $store(COPY, $late);
                $store(CURSOR, ['text' => $text] + $early);
                checkWrite(!TranslationBlocks::write(COPY, $german, $german) && get_option(COPY) === $late, "$label: the copy was taken back");
            }
        }
    }
    checkWrite($fallbacks === 0, 'This database does not know the statement');
    echo "ConditionalWriteDatabaseTest: OK ({$wpdb->link->server_info})\n";
} finally {
    $other->run('UNLOCK TABLES');
    $other->run('ROLLBACK');
    foreach (['InnoDB', 'MyISAM'] as $engine) $other->run("DROP TABLE IF EXISTS deepglot_conditional_write_$engine");
}
