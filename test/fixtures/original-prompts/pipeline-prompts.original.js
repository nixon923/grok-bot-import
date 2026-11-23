/**
 * Verbatim copy of the original pipeline prompts from the upstream repo.
 * Source: upstream server/prompts/pipeline-prompts.js
 * The `export … from './listingManager.js'` re-export line is stripped so this loads standalone.
 *
 * sha256 of each constant (computed at fixture creation time):
 *   LISTING_ALL_IN_ONE_* updated S14 (single description + gmc_description).
 *   LISTING_ALL_IN_ONE_SYSTEM_PROMPT: 338ec5b546ca6b11dba37fb61267149a324fb1eaf7949f22a050a727e364634b (7653 bytes)
 *   LISTING_ALL_IN_ONE_USER_PROMPT:   e0ea4a9f27aeda380655eb93cb31e1c0ec7c5b884083a73ff24e3475cc2bd230 (1012 bytes)
 *   SEO_TITLE_SIMPLE_* updated S12 (buyer keywords).
 *   SEO_TITLE_SIMPLE_SYSTEM_PROMPT:   a5e223fe194715ed02805205ce8960cbe6631ec2984c98332b814f29375e8c19 (6984 bytes)
 *   SEO_TITLE_SIMPLE_USER_PROMPT:     dd11eba87d360da120bc7ec3f26ca723c8551f8d5b4e2bdf5c431cad862bb78d (1889 bytes)
 */

export const EXPECTED_HASHES = {
  LISTING_ALL_IN_ONE_SYSTEM_PROMPT: '338ec5b546ca6b11dba37fb61267149a324fb1eaf7949f22a050a727e364634b',
  LISTING_ALL_IN_ONE_USER_PROMPT: 'e0ea4a9f27aeda380655eb93cb31e1c0ec7c5b884083a73ff24e3475cc2bd230',
  SEO_TITLE_SIMPLE_SYSTEM_PROMPT: 'a5e223fe194715ed02805205ce8960cbe6631ec2984c98332b814f29375e8c19',
  SEO_TITLE_SIMPLE_USER_PROMPT: 'dd11eba87d360da120bc7ec3f26ca723c8551f8d5b4e2bdf5c431cad862bb78d',
};

export const EXPECTED_LENGTHS = {
  LISTING_ALL_IN_ONE_SYSTEM_PROMPT: 7653,
  LISTING_ALL_IN_ONE_USER_PROMPT: 1012,
  SEO_TITLE_SIMPLE_SYSTEM_PROMPT: 6984,
  SEO_TITLE_SIMPLE_USER_PROMPT: 1889,
};

/** Pre-S12 SEO defaults — for DB migration tests only. */
export const LEGACY_SEO_HASHES = {
  SEO_TITLE_SIMPLE_SYSTEM_PROMPT: 'ea7960fd6ac6498af523a41a473e5bbadde607b6dd83cf2a8410db9955bb2605',
  SEO_TITLE_SIMPLE_USER_PROMPT: 'f055a63390f458f674c9babd9ee3c909d114bf2a5608ac8e644a3d3365913be8',
};
