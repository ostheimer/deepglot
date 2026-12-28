<?php

namespace Deepglot\Frontend;

use Native_SEO\Frontend\Robots;
use Native_SEO\Meta;
use Native_SEO\Options as NativeOptions;

/** Resolve each plugin's defaults and overrides independently, only while active. */
final class SitemapIndexability
{
    private const BATCH_SIZE = 500;

    private bool $yoast;
    private array $nativeGroups = [];
    private array $yoastGroups = [];
    private bool $ostheimer;

    public function __construct()
    {
        $this->yoast = defined('WPSEO_VERSION') && is_callable(['WPSEO_Options', 'get']);
        $this->ostheimer = defined('NATIVE_SEO_VERSION')
            && is_callable([NativeOptions::class, 'get'])
            && is_callable([Robots::class, 'resolve_directives'])
            && defined(Meta::class . '::ROBOTS');

        if ($this->ostheimer) {
            foreach (['noindex_post_types', 'noindex_taxonomies'] as $key) {
                $this->nativeGroups[$key] = (array) NativeOptions::get($key);
            }
        }
    }

    public function allowsPost(int $id, string $type): bool
    {
        if ($this->yoast) {
            $override = get_post_meta($id, '_yoast_wpseo_meta-robots-noindex', true);
            if ($override === '1' || ($override !== '2' && $this->yoastExcluded('noindex-' . $type))) {
                return false;
            }
        }

        return !$this->ostheimer || $this->allowsNative(
            get_post_meta($id, Meta::ROBOTS, true),
            'noindex_post_types',
            $type
        );
    }

    public function allowsTerm(object $term, string $taxonomy): bool
    {
        if ($this->yoast) {
            // Pass the object: Yoast would look up the term again for a numeric ID.
            $override = is_callable(['WPSEO_Taxonomy_Meta', 'get_term_meta'])
                ? \WPSEO_Taxonomy_Meta::get_term_meta($term, $taxonomy, 'noindex')
                : 'default';
            if ($override === 'noindex' || ($override !== 'index' && $this->yoastExcluded('noindex-tax-' . $taxonomy))) {
                return false;
            }
        }

        return !$this->ostheimer || $this->allowsNative(
            get_term_meta($term->term_id, Meta::ROBOTS, true),
            'noindex_taxonomies',
            $taxonomy
        );
    }

    public function primePosts(array $ids): void
    {
        if ($ids && ($this->yoast || $this->ostheimer)) {
            foreach (array_chunk($ids, self::BATCH_SIZE) as $batch) {
                _prime_post_caches($batch, false, true);
            }
        }
    }

    public function primeTerms(array $terms): void
    {
        if ($terms && $this->ostheimer) {
            foreach (array_chunk(array_column($terms, 'term_id'), self::BATCH_SIZE) as $batch) {
                update_meta_cache('term', $batch);
            }
        }
    }

    private function yoastExcluded(string $key): bool
    {
        return $this->yoastGroups[$key] ??= (bool) \WPSEO_Options::get($key, false);
    }

    private function allowsNative($value, string $option, string $group): bool
    {
        $excluded = in_array($group, $this->nativeGroups[$option], true);
        $directives = Robots::resolve_directives(is_scalar($value) ? (string) $value : '', $excluded);
        return empty($directives['noindex']);
    }
}
