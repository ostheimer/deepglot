<?php

/**
 * Minimal WordPress function surface for standalone plugin unit tests.
 */

if (!defined('ABSPATH')) {
    define('ABSPATH', dirname(__DIR__) . DIRECTORY_SEPARATOR);
}

if (!function_exists('wp_parse_url')) {
    function wp_parse_url(string $url, int $component = -1): array|int|string|null|false
    {
        return parse_url($url, $component);
    }
}

if (!function_exists('wp_sanitize_redirect')) {
    function wp_sanitize_redirect(string $location): string
    {
        // The redirect tests exercise WordPress's removal of a raw apostrophe
        // before the wp_redirect location filter runs.
        return str_replace("'", '', $location);
    }
}

if (!function_exists('wp_unslash')) {
    function wp_unslash(mixed $value): mixed
    {
        return $value;
    }
}

require_once dirname(__DIR__) . '/includes/Support/RequestInput.php';
require_once dirname(__DIR__) . '/includes/Support/WriterLock.php';

// This file is prepended and also runs as one of the tests.
if (!trait_exists('DeepglotInsertStatements', false)) {
    /**
     * The INSERT statements of the plugin, executed on $GLOBALS['db'] as a database
     * does: what the text of the statement does not ask for is not checked either.
     * ConditionalWriteDatabaseTest runs the conditional one on a real MySQL.
     */
    trait DeepglotInsertStatements
    {
        private string $statement = '';

        public function prepare($sql, ...$values)
        {
            $this->statement = $sql;
            // WordPress forgets the last error with the next statement.
            $this->last_error = '';
            return count($values) > 1 ? $values : $values[0];
        }

        public function query($values)
        {
            [$name, $value] = $values;
            // A visitor in between prepares statements as well.
            $statement = $this->statement;
            if ($callback = $GLOBALS['atWrite']) $callback($name);
            if (!empty($GLOBALS['unknownStatement']) && !str_contains($statement, 'INSERT IGNORE')) {
                $this->last_error = 'You have an error in your SQL syntax';
                return false;
            }
            if ($GLOBALS['failing'] === $name) {
                $this->last_error = 'Lock wait timeout exceeded; try restarting transaction';
                return false;
            }
            $stored = $GLOBALS['db'][$name] ?? null;
            if (str_contains($statement, 'stored_position.option_name = %s')) {
                $position = $GLOBALS['db'][$values[2]] ?? null;
                if ($position === null || (str_contains($statement, 'stored_position.option_value') && $position !== $values[3])) return 0;
            }
            if ($stored !== null && !str_contains($statement, 'ON DUPLICATE KEY UPDATE option_value')) return 0;
            $GLOBALS['db'][$name] = $value;
            // As MySQL counts: a new row 1, a changed one 2, the same content 0.
            return $stored === null ? 1 : ($stored === $value ? 0 : 2);
        }
    }
}
