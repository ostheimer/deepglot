<?php

/**
 * Canonical SEO regression coverage for the output-buffer pipeline.
 *
 * Deepglot must provide one absolute self-canonical when WordPress/its SEO
 * plugins do not render one. An existing SEO-plugin canonical remains the
 * owner of that element and must be localized without adding a duplicate.
 */

function canonicalOutputAssert(bool $condition, string $message): void
{
    if (!$condition) {
        $GLOBALS['_canonical_output_failures'][] = $message;
    }
}

$GLOBALS['_canonical_output_failures'] = [];

if (!function_exists('__')) {
    function __($text, $domain = null) { return $text; }
}
if (!function_exists('home_url')) {
    function home_url($path = '/') { return 'https://example.com' . $path; }
}
if (!function_exists('add_query_arg')) {
    function add_query_arg() {
        $args = func_get_args();
        $url = end($args);
        return is_string($url) ? $url : '/';
    }
}
if (!function_exists('wp_doing_ajax')) {
    function wp_doing_ajax() { return false; }
}
if (!function_exists('wp_is_json_request')) {
    function wp_is_json_request() { return false; }
}
if (!function_exists('is_admin')) {
    function is_admin() { return false; }
}
if (!function_exists('get_option')) {
    $GLOBALS['_deepglot_options'] = [];
    function get_option($key, $default = false) { return $GLOBALS['_deepglot_options'][$key] ?? $default; }
    function update_option($key, $value) { $GLOBALS['_deepglot_options'][$key] = $value; return true; }
    function get_transient($key) { return false; }
    function set_transient($key, $value, $ttl = 0) { return true; }
    function is_wp_error($value) { return false; }
    function wp_parse_args($args, $defaults = []) { return array_merge($defaults, is_array($args) ? $args : []); }
    function sanitize_text_field($value) { return trim((string) $value); }
    function sanitize_textarea_field($value) { return trim((string) $value); }
    function esc_url_raw($value) { return (string) $value; }
    function untrailingslashit($value) { return rtrim((string) $value, '/'); }
    if (!defined('DAY_IN_SECONDS')) define('DAY_IN_SECONDS', 86400);
    if (!defined('YEAR_IN_SECONDS')) define('YEAR_IN_SECONDS', 31536000);
}

require_once __DIR__ . '/../includes/Config/Options.php';
require_once __DIR__ . '/../includes/Api/Client.php';
require_once __DIR__ . '/../includes/Support/TranslationCache.php';
require_once __DIR__ . '/../includes/Support/UrlLanguageResolver.php';
require_once __DIR__ . '/../includes/Support/SiteRouting.php';
require_once __DIR__ . '/../includes/Support/BotDetector.php';
require_once __DIR__ . '/../includes/Frontend/JsonLdTranslator.php';
require_once __DIR__ . '/../includes/Support/HtmlDocument.php';
require_once __DIR__ . '/../includes/Frontend/HtmlTranslator.php';
require_once __DIR__ . '/../includes/Frontend/LinkRewriter.php';
require_once __DIR__ . '/../includes/Frontend/HreflangInjector.php';
require_once __DIR__ . '/../includes/Frontend/RequestRouter.php';
require_once __DIR__ . '/../includes/Frontend/OutputBuffer.php';

use Deepglot\Config\Options;
use Deepglot\Frontend\HreflangInjector;
use Deepglot\Frontend\HtmlTranslator;
use Deepglot\Frontend\LinkRewriter;
use Deepglot\Frontend\OutputBuffer;
use Deepglot\Frontend\RequestRouter;
use Deepglot\Support\SiteRouting;
use Deepglot\Support\UrlLanguageResolver;

class CanonicalOutputTranslator extends HtmlTranslator
{
    public function __construct() {}

    public function translate(string $html, string $targetLanguage, string $requestUrl = '', int $bot = 0): string
    {
        return $html;
    }
}

/** @return DOMElement[] */
function canonicalOutputLinks(string $html): array
{
    $doc = new DOMDocument();
    libxml_use_internal_errors(true);
    $doc->loadHTML($html, LIBXML_HTML_NOIMPLIED | LIBXML_HTML_NODEFDTD | LIBXML_NOWARNING | LIBXML_NOERROR);
    libxml_clear_errors();

    $canonicals = [];
    foreach ($doc->getElementsByTagName('link') as $link) {
        if (!$link instanceof DOMElement) {
            continue;
        }

        $tokens = preg_split('/\s+/u', strtolower(trim($link->getAttribute('rel')))) ?: [];
        if (in_array('canonical', $tokens, true)) {
            $canonicals[] = $link;
        }
    }

    return $canonicals;
}

/** @return array<string, string> */
function canonicalOutputHreflangHrefs(string $html): array
{
    $doc = new DOMDocument();
    libxml_use_internal_errors(true);
    $doc->loadHTML($html, LIBXML_HTML_NOIMPLIED | LIBXML_HTML_NODEFDTD | LIBXML_NOWARNING | LIBXML_NOERROR);
    libxml_clear_errors();

    $hrefs = [];
    foreach ($doc->getElementsByTagName('link') as $link) {
        if (!$link instanceof DOMElement || !$link->hasAttribute('hreflang')) {
            continue;
        }

        $hrefs[$link->getAttribute('hreflang')] = $link->getAttribute('href');
    }

    return $hrefs;
}

update_option(Options::OPTION_KEY, array_merge(Options::defaults(), [
    'enabled' => true,
    'api_key' => 'dg_test_key',
    'source_language' => 'de',
    'target_languages' => ['en'],
]));

$options = new Options();
$resolver = new UrlLanguageResolver('de', ['en']);
$routing = new SiteRouting(
    $resolver,
    'https://example.com',
    'PATH_PREFIX',
    [],
    ['en' => ['produkte' => 'products']]
);
$buffer = new OutputBuffer(
    $options,
    $resolver,
    new CanonicalOutputTranslator(),
    new LinkRewriter($routing),
    new HreflangInjector($options, $routing),
    new RequestRouter($options, $routing),
    $routing
);

$withoutCanonical = '<!doctype html><html lang="de"><head><title>Produkte</title></head><body></body></html>';

$_SERVER['HTTP_HOST'] = 'example.com';
$_SERVER['REQUEST_URI'] = '/produkte/';
$source = $buffer->processSource($withoutCanonical);
$sourceCanonicals = canonicalOutputLinks($source);
canonicalOutputAssert(count($sourceCanonicals) === 1, 'Source output must contain exactly one canonical link when no SEO plugin emits one.');
canonicalOutputAssert(
    $sourceCanonicals[0]->getAttribute('href') === 'https://example.com/produkte/',
    'Source output canonical must point to the absolute source URL.'
);

$_SERVER['REQUEST_URI'] = '/en/products/';
$target = $buffer->process($withoutCanonical, 'en');
$targetCanonicals = canonicalOutputLinks($target);
canonicalOutputAssert(count($targetCanonicals) === 1, 'Target output must contain exactly one canonical link when no SEO plugin emits one.');
canonicalOutputAssert(
    $targetCanonicals[0]->getAttribute('href') === 'https://example.com/en/products/',
    'Target output canonical must include the active language and translated URL slug.'
);

$_SERVER['REQUEST_URI'] = '/?p=123&utm_source=newsletter';
$plainPermalink = $buffer->processSource($withoutCanonical);
$plainPermalinkCanonicals = canonicalOutputLinks($plainPermalink);
$plainPermalinkHreflangs = canonicalOutputHreflangHrefs($plainPermalink);
canonicalOutputAssert(
    count($plainPermalinkCanonicals) === 1
    && $plainPermalinkCanonicals[0]->getAttribute('href') === 'https://example.com/?p=123',
    'A WordPress plain permalink must retain its content-defining post ID while dropping tracking parameters.'
);
canonicalOutputAssert(
    ($plainPermalinkHreflangs['de'] ?? '') === 'https://example.com/?p=123'
    && ($plainPermalinkHreflangs['en'] ?? '') === 'https://example.com/en/?p=123'
    && ($plainPermalinkHreflangs['x-default'] ?? '') === 'https://example.com/?p=123',
    'Plain-permalink hreflang URLs must retain the same post ID in every language.'
);

$_SERVER['REQUEST_URI'] = '/?p=123&s=ignored&utm_source=newsletter';
$plainPermalinkWithSearch = $buffer->processSource($withoutCanonical);
$plainPermalinkWithSearchCanonicals = canonicalOutputLinks($plainPermalinkWithSearch);
canonicalOutputAssert(
    count($plainPermalinkWithSearchCanonicals) === 1
    && $plainPermalinkWithSearchCanonicals[0]->getAttribute('href') === 'https://example.com/?p=123',
    'A valid singular ID must take precedence over an additional search parameter, matching WordPress routing.'
);

$_SERVER['REQUEST_URI'] = '/?page_id=0042&utm_campaign=duplicate';
$plainPage = $buffer->processSource($withoutCanonical);
$plainPageCanonicals = canonicalOutputLinks($plainPage);
canonicalOutputAssert(
    count($plainPageCanonicals) === 1
    && $plainPageCanonicals[0]->getAttribute('href') === 'https://example.com/?page_id=42',
    'A plain page permalink must retain and normalize its content-defining page ID.'
);

$_SERVER['REQUEST_URI'] = '/?attachment_id=7&fbclid=campaign';
$plainAttachment = $buffer->processSource($withoutCanonical);
$plainAttachmentCanonicals = canonicalOutputLinks($plainAttachment);
canonicalOutputAssert(
    count($plainAttachmentCanonicals) === 1
    && $plainAttachmentCanonicals[0]->getAttribute('href') === 'https://example.com/?attachment_id=7',
    'A plain attachment permalink must retain its content-defining attachment ID.'
);

foreach ([
    '/?p%5Bpost%5D=123&utm_source=newsletter',
    '/?p=-1&utm_source=newsletter',
    '/?p=0&utm_source=newsletter',
    '/?p=1e3&utm_source=newsletter',
    '/?p=%20123%20&utm_source=newsletter',
    '/?p=' . PHP_INT_MAX . '0&utm_source=newsletter',
    '/?p=123&p=456&utm_source=newsletter',
    '/?p=123&page_id=42&utm_source=newsletter',
    '/?page.id=42&utm_source=newsletter',
    '/?attachment+id=7&utm_source=newsletter',
    '/?p%00=123&utm_source=newsletter',
] as $invalidPlainPermalink) {
    $_SERVER['REQUEST_URI'] = $invalidPlainPermalink;
    $invalidPlainOutput = $buffer->processSource($withoutCanonical);
    $invalidPlainCanonicals = canonicalOutputLinks($invalidPlainOutput);
    canonicalOutputAssert(
        count($invalidPlainCanonicals) === 1
        && $invalidPlainCanonicals[0]->getAttribute('href') === 'https://example.com/',
        'Nested, non-positive or ambiguous plain-permalink identifiers must be discarded.'
    );
}

$_SERVER['REQUEST_URI'] = '/?paged=2&utm_source=newsletter';
$plainArchivePage = $buffer->processSource($withoutCanonical);
$plainArchiveCanonicals = canonicalOutputLinks($plainArchivePage);
canonicalOutputAssert(
    count($plainArchiveCanonicals) === 1
    && $plainArchiveCanonicals[0]->getAttribute('href') === 'https://example.com/?paged=2',
    'A non-search plain archive must retain a valid page number greater than one.'
);

foreach ([
    '/?paged=0&utm_source=newsletter',
    '/?paged=1&utm_source=newsletter',
    '/?paged%5Bpage%5D=2&utm_source=newsletter',
    '/?paged=-2&utm_source=newsletter',
    '/?paged=2e1&utm_source=newsletter',
    '/?paged=%202%20&utm_source=newsletter',
] as $invalidPlainPage) {
    $_SERVER['REQUEST_URI'] = $invalidPlainPage;
    $invalidPlainPageOutput = $buffer->processSource($withoutCanonical);
    $invalidPlainPageCanonicals = canonicalOutputLinks($invalidPlainPageOutput);
    canonicalOutputAssert(
        count($invalidPlainPageCanonicals) === 1
        && $invalidPlainPageCanonicals[0]->getAttribute('href') === 'https://example.com/',
        'Page zero, page one and malformed non-search pagination must be discarded.'
    );
}

$_SERVER['REQUEST_URI'] = '/?s=Zahnimplantat&utm_source=newsletter&gclid=campaign';
$sourceSearch = $buffer->processSource($withoutCanonical);
$sourceSearchCanonicals = canonicalOutputLinks($sourceSearch);
canonicalOutputAssert(
    count($sourceSearchCanonicals) === 1
    && $sourceSearchCanonicals[0]->getAttribute('href') === 'https://example.com/?s=Zahnimplantat',
    'Source search output must keep only its relevant search query in the self-canonical.'
);

$_SERVER['REQUEST_URI'] = '/en/?s=Zahnimplantat&utm_medium=email&fbclid=campaign';
$targetSearch = $buffer->process($withoutCanonical, 'en');
$targetSearchCanonicals = canonicalOutputLinks($targetSearch);
canonicalOutputAssert(
    count($targetSearchCanonicals) === 1
    && $targetSearchCanonicals[0]->getAttribute('href') === 'https://example.com/en/?s=Zahnimplantat',
    'Target search output must keep only its relevant search query in the localized self-canonical.'
);

$_SERVER['REQUEST_URI'] = '/?utm_source=newsletter&s=Zahn%C3%A4rzte+%26+Implantate';
$encodedSearch = $buffer->processSource($withoutCanonical);
$encodedSearchCanonicals = canonicalOutputLinks($encodedSearch);
canonicalOutputAssert(
    count($encodedSearchCanonicals) === 1
    && $encodedSearchCanonicals[0]->getAttribute('href')
        === 'https://example.com/?s=Zahn%C3%A4rzte%20%26%20Implantate',
    'Search canonicals must use stable RFC 3986 encoding instead of copying arbitrary raw query syntax.'
);

$_SERVER['REQUEST_URI'] = '/?utm_source=newsletter&paged=2&s=Zahnimplantat';
$pagedSearch = $buffer->processSource($withoutCanonical);
$pagedSearchCanonicals = canonicalOutputLinks($pagedSearch);
$pagedSearchHreflangs = canonicalOutputHreflangHrefs($pagedSearch);
canonicalOutputAssert(
    count($pagedSearchCanonicals) === 1
    && $pagedSearchCanonicals[0]->getAttribute('href')
        === 'https://example.com/?s=Zahnimplantat&paged=2',
    'A paginated source search must self-canonicalize to its own result page while dropping tracking parameters.'
);
canonicalOutputAssert(
    ($pagedSearchHreflangs['de'] ?? '') === 'https://example.com/?s=Zahnimplantat&paged=2'
    && ($pagedSearchHreflangs['en'] ?? '') === 'https://example.com/en/?s=Zahnimplantat&paged=2'
    && ($pagedSearchHreflangs['x-default'] ?? '') === 'https://example.com/?s=Zahnimplantat&paged=2',
    'Paginated search hreflang URLs must retain the same result page in every language.'
);

$_SERVER['REQUEST_URI'] = '/?s=Zahnimplantat&paged=1&utm_campaign=duplicate';
$firstSearchPage = $buffer->processSource($withoutCanonical);
$firstSearchPageCanonicals = canonicalOutputLinks($firstSearchPage);
canonicalOutputAssert(
    count($firstSearchPageCanonicals) === 1
    && $firstSearchPageCanonicals[0]->getAttribute('href') === 'https://example.com/?s=Zahnimplantat',
    'An explicit first search page must canonicalize to the base search URL.'
);

$_SERVER['REQUEST_URI'] = '/en/?fbclid=campaign&post_type=page&s=Zahnimplantat';
$postTypeSearch = $buffer->process($withoutCanonical, 'en');
$postTypeSearchCanonicals = canonicalOutputLinks($postTypeSearch);
$postTypeSearchHreflangs = canonicalOutputHreflangHrefs($postTypeSearch);
canonicalOutputAssert(
    count($postTypeSearchCanonicals) === 1
    && $postTypeSearchCanonicals[0]->getAttribute('href')
        === 'https://example.com/en/?s=Zahnimplantat&post_type=page',
    'A post-type-specific target search must retain its result scope while dropping tracking parameters.'
);
canonicalOutputAssert(
    ($postTypeSearchHreflangs['de'] ?? '') === 'https://example.com/?s=Zahnimplantat&post_type=page'
    && ($postTypeSearchHreflangs['en'] ?? '') === 'https://example.com/en/?s=Zahnimplantat&post_type=page'
    && ($postTypeSearchHreflangs['x-default'] ?? '') === 'https://example.com/?s=Zahnimplantat&post_type=page',
    'Post-type-specific search hreflang URLs must retain the same result scope in every language.'
);

$_SERVER['REQUEST_URI'] = '/?s=Zahnimplantat&paged%5Bpage%5D=2&post_type%5B%5D=page&utm_medium=email';
$nestedSearch = $buffer->processSource($withoutCanonical);
$nestedSearchCanonicals = canonicalOutputLinks($nestedSearch);
canonicalOutputAssert(
    count($nestedSearchCanonicals) === 1
    && $nestedSearchCanonicals[0]->getAttribute('href') === 'https://example.com/?s=Zahnimplantat',
    'Nested or otherwise invalid semantic search parameters must be ignored safely.'
);

$withSeoCanonical = '<!doctype html><html lang="de"><head>'
    . '<link rel="  CANONICAL  " href="https://example.com/produkte/" data-seo-provider="yoast">'
    . '<title>Produkte</title></head><body></body></html>';
$localizedSeoOutput = $buffer->process($withSeoCanonical, 'en');
$localizedSeoCanonicals = canonicalOutputLinks($localizedSeoOutput);
canonicalOutputAssert(count($localizedSeoCanonicals) === 1, 'Deepglot must not duplicate an existing SEO-plugin canonical.');
canonicalOutputAssert(
    $localizedSeoCanonicals[0]->getAttribute('href') === 'https://example.com/en/products/',
    'Existing internal SEO-plugin canonical must be localized to the active target URL.'
);
canonicalOutputAssert(
    $localizedSeoCanonicals[0]->getAttribute('data-seo-provider') === 'yoast',
    'Deepglot must preserve the existing SEO-plugin canonical element.'
);

$combinedCanonical = '<!doctype html><html lang="de"><head>'
    . '<link rel="canonical alternate" hreflang="en" href="https://example.com/produkte/" data-seo-provider="combined">'
    . '<title>Produkte</title></head><body></body></html>';
$_SERVER['REQUEST_URI'] = '/produkte/';
$cleanedCombinedOutput = $buffer->processSource($combinedCanonical);
$cleanedCombinedCanonicals = canonicalOutputLinks($cleanedCombinedOutput);
canonicalOutputAssert(
    count($cleanedCombinedCanonicals) === 1,
    'Removing stale hreflang metadata must not remove a canonical relation carried by the same link element.'
);
if (isset($cleanedCombinedCanonicals[0])) {
    $combinedTokens = preg_split(
        '/\s+/u',
        strtolower(trim($cleanedCombinedCanonicals[0]->getAttribute('rel')))
    ) ?: [];
    canonicalOutputAssert(
        $cleanedCombinedCanonicals[0]->getAttribute('data-seo-provider') === 'combined',
        'Combined SEO metadata must retain ownership of its canonical element.'
    );
    canonicalOutputAssert(
        !in_array('alternate', $combinedTokens, true)
        && !$cleanedCombinedCanonicals[0]->hasAttribute('hreflang'),
        'Stale alternate/hreflang metadata must be removed while preserving the canonical relation.'
    );
}

$robots = '<meta name="robots" content="index, follow">'
    . '<meta name="ROBOTS" content="max-image-preview:large, NoIndex, follow">';
$noindex = str_replace('</head>', $robots . '</head>', $withoutCanonical);
$_SERVER['REQUEST_URI'] = '/?paged=2';
$archive = $buffer->processSource($noindex);
canonicalOutputAssert(canonicalOutputLinks($archive) === [], 'Noindex archives must stay without a canonical.');
canonicalOutputAssert(
    canonicalOutputHreflangHrefs($archive) === canonicalOutputHreflangHrefs($plainArchivePage),
    'Noindex must preserve the paginated language cluster.'
);

$_SERVER['REQUEST_URI'] = '/en/products/';
$translatedArchive = $buffer->process($noindex, 'en');
canonicalOutputAssert(
    canonicalOutputLinks($translatedArchive) === []
    && canonicalOutputHreflangHrefs($translatedArchive) === canonicalOutputHreflangHrefs($target),
    'Translated noindex archives must retain only the language cluster.'
);
$explicit = str_replace('</head>', $robots . '</head>', $withSeoCanonical);
$preserved = canonicalOutputLinks($buffer->process($explicit, 'en'));
canonicalOutputAssert(
    count($preserved) === 1 && $preserved[0]->getAttribute('href') === 'https://example.com/en/products/'
    && $preserved[0]->getAttribute('data-seo-provider') === 'yoast',
    'Noindex must not remove or duplicate a localized explicit canonical.'
);
canonicalOutputAssert(
    canonicalOutputLinks($buffer->processSource(str_replace('NoIndex', 'none', $noindex))) === [],
    'The robots shorthand none also excludes indexing.'
);
$indexable = str_replace('NoIndex', 'noindex-other, max-image-preview: none', $noindex);
$indexable = str_replace('</head>', '<meta name="description" content="noindex"></head>', $indexable);
canonicalOutputAssert(
    count(canonicalOutputLinks($buffer->processSource($indexable))) === 1,
    'Unrelated metadata and partial matches must not block a fallback.'
);

$settings = $options->all();
update_option(Options::OPTION_KEY, array_merge($settings, ['visible_target_languages' => []]));
$hidden = $buffer->process($withoutCanonical, 'en');
canonicalOutputAssert(
    str_contains($hidden, 'content="noindex, follow"') && canonicalOutputLinks($hidden) === []
    && !isset(canonicalOutputHreflangHrefs($hidden)['en']),
    'Hidden targets must be noindex before the fallback decision and absent from discovery.'
);
update_option(Options::OPTION_KEY, $settings);

http_response_code(404);
$_SERVER['REQUEST_URI'] = '/nicht-vorhanden/';
$missingSource = $buffer->processSource($withoutCanonical);
canonicalOutputAssert(
    canonicalOutputLinks($missingSource) === [],
    'A 404 source response must not receive a fallback self-canonical.'
);

http_response_code(500);
$_SERVER['REQUEST_URI'] = '/en/products/';
$failedTarget = $buffer->process($withoutCanonical, 'en');
canonicalOutputAssert(
    canonicalOutputLinks($failedTarget) === [],
    'A 5xx target response must not receive a fallback self-canonical.'
);

http_response_code(302);
$_SERVER['REQUEST_URI'] = '/weiterleitung/';
$redirectSource = $buffer->processSource($withoutCanonical);
canonicalOutputAssert(
    canonicalOutputLinks($redirectSource) === [],
    'A redirect response must not receive a fallback self-canonical; the fallback is limited to 2xx documents.'
);

http_response_code(500);
$_SERVER['REQUEST_URI'] = '/en/products/';
$existingErrorCanonical = $buffer->process($withSeoCanonical, 'en');
$existingErrorCanonicals = canonicalOutputLinks($existingErrorCanonical);
canonicalOutputAssert(
    count($existingErrorCanonicals) === 1
    && $existingErrorCanonicals[0]->getAttribute('data-seo-provider') === 'yoast',
    'Suppressing the fallback on an error response must not remove an existing SEO-plugin canonical.'
);
http_response_code(200);

if ($GLOBALS['_canonical_output_failures'] !== []) {
    foreach ($GLOBALS['_canonical_output_failures'] as $failure) {
        fwrite(STDERR, '✗ ' . $failure . PHP_EOL);
    }
    exit(1);
}

fwrite(STDOUT, "CanonicalOutputTest: OK\n");
