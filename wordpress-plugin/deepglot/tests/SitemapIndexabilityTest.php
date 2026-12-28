<?php

namespace Native_SEO {
    class Options {
        public static function get($key) { return $GLOBALS['groups'][$key] ?? []; }
    }
    class Meta { const ROBOTS = '_native_seo_robots'; }
}
namespace Native_SEO\Frontend {
    class Robots {
        public static function resolve_directives($value, $default) {
            $tokens = explode(',', $value);
            return ['noindex' => in_array('noindex', $tokens) || ($default && !in_array('index', $tokens))];
        }
    }
}
namespace {
    class WPSEO_Options {
        public static function get($key, $default) { return $GLOBALS['groups'][$key] ?? $default; }
    }
    class WPSEO_Taxonomy_Meta {
        public static function get_term_meta($term, $taxonomy, $field) {
            return $GLOBALS['terms'][$taxonomy][$term->term_id][$field] ?? 'default';
        }
    }
    function get_post_meta($id, $key, $single) { return $GLOBALS['meta'][$id][$key] ?? ''; }
    function get_term_meta($id, $key, $single) { return $GLOBALS['meta'][$id][$key] ?? ''; }
    function update_meta_cache($type, $ids) { $GLOBALS['batches'][$type][] = $ids; }
    function _prime_post_caches($ids, $terms, $meta) {
        if ($meta) update_meta_cache('post', $ids);
    }
    require __DIR__ . '/MultilingualSitemapTest.php';
    require_once __DIR__ . '/../includes/Frontend/SitemapIndexability.php';
    $map = makeSitemap();
    $GLOBALS['_deepglot_sitemap_injected_entries'] = [['loc' => 'https://example.com/added/']];
    $all = $map->collectSourceEntries();
    $groups = ['noindex-post' => true, 'noindex-page' => true, 'noindex-tax-category' => true,
        'noindex_post_types' => ['post', 'page'], 'noindex_taxonomies' => ['category']];
    sitemapAssert($map->collectSitemapEntries() === $all, 'Inactive plugins have no effect');
    define('WPSEO_VERSION', 'test');
    $groups = ['noindex-post' => true, 'noindex-page' => true, 'noindex-tax-category' => true];
    $visible = fn() => array_column($map->collectSitemapEntries(), 'loc');
    $remaining = ['https://example.com/', 'https://example.com/added/'];
    $entries = $map->collectSitemapEntries();
    sitemapAssert(array_column($entries, 'loc') === $remaining, 'Yoast excludes post types and taxonomy before the filter');
    $xml = $map->buildXml($entries);
    sitemapAssert(!str_contains($xml, '/news/') && !str_contains($xml, '/category/tipps/'),
        'No language variant or alternate leaks into XML');
    sitemapAssert(str_contains($xml, '/en/added/') && str_contains($xml, '/fr/added/'),
        'Filter additions still expand into all target languages');
    sitemapAssert($batches['post'] === [[11,12,13], [11,12,13]], 'Batch metadata per type');
    $batches = [];
    (new \Deepglot\Frontend\SitemapIndexability())->primePosts(range(1, 1200));
    sitemapAssert(array_map('count', $batches['post']) === [500, 500, 200], 'Bound post cache batches');
    $meta[11]['_yoast_wpseo_meta-robots-noindex'] = '2';
    $terms['category'][21]['noindex'] = 'index';
    sitemapAssert($map->collectSitemapEntries() === $all, 'Yoast explicit index wins');
    $groups = [];
    $meta[11]['_yoast_wpseo_meta-robots-noindex'] = '1';
    $terms['category'][21]['noindex'] = 'noindex';
    sitemapAssert($visible() === $remaining, 'Yoast individual noindex wins');
    sitemapAssert($map->collectSourceEntries(500) === $all, 'Sync still includes noindex URLs');
    $meta = $terms = [];
    define('NATIVE_SEO_VERSION', 'test');
    $groups = ['noindex_post_types' => ['post','page'], 'noindex_taxonomies' => ['category']];
    update_option('show_on_front', 'page');
    update_option('page_on_front', 11);
    sitemapAssert($visible() === ['https://example.com/added/'], 'Ostheimer excludes groups including static home');
    $meta[11]['_native_seo_robots'] = $meta[21]['_native_seo_robots'] = 'index,nofollow';
    sitemapAssert($map->collectSitemapEntries() === $all, 'Ostheimer explicit index wins');
    $groups = [];
    $meta[11]['_native_seo_robots'] = $meta[21]['_native_seo_robots'] = 'noindex,nofollow';
    sitemapAssert($visible() === ['https://example.com/added/'], 'Ostheimer individual exclusions');
    sitemapAssert($map->collectSourceEntries(500) === $all, 'Ostheimer leaves sync unchanged');
}
