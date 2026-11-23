/**
 * Verbatim copy of the original pipeline prompts from the upstream repo.
 * Source: upstream server/prompts/pipeline-prompts.js
 * The `export … from './listingManager.js'` re-export line is stripped so this loads standalone.
 *
 * sha256 of each constant (computed at fixture creation time):
 *   LISTING_ALL_IN_ONE_SYSTEM_PROMPT: 44746a83ea29864c7022d1372bf3d8cd43d5a9c75c8767b4d76ef5794f9b501d (7009 bytes)
 *   LISTING_ALL_IN_ONE_USER_PROMPT:   97252ccc7af435b56bf50433b8a8476fb14385409f82c82414b5eec8f6ca83d6 (922 bytes)
 *   SEO_TITLE_SIMPLE_* updated S12 (buyer keywords); LISTING_* unchanged.
 *   SEO_TITLE_SIMPLE_SYSTEM_PROMPT:   a5e223fe194715ed02805205ce8960cbe6631ec2984c98332b814f29375e8c19 (6984 bytes)
 *   SEO_TITLE_SIMPLE_USER_PROMPT:     dd11eba87d360da120bc7ec3f26ca723c8551f8d5b4e2bdf5c431cad862bb78d (1889 bytes)
 */

export const EXPECTED_HASHES = {
  LISTING_ALL_IN_ONE_SYSTEM_PROMPT: '44746a83ea29864c7022d1372bf3d8cd43d5a9c75c8767b4d76ef5794f9b501d',
  LISTING_ALL_IN_ONE_USER_PROMPT: '97252ccc7af435b56bf50433b8a8476fb14385409f82c82414b5eec8f6ca83d6',
  SEO_TITLE_SIMPLE_SYSTEM_PROMPT: 'a5e223fe194715ed02805205ce8960cbe6631ec2984c98332b814f29375e8c19',
  SEO_TITLE_SIMPLE_USER_PROMPT: 'dd11eba87d360da120bc7ec3f26ca723c8551f8d5b4e2bdf5c431cad862bb78d',
};

export const EXPECTED_LENGTHS = {
  LISTING_ALL_IN_ONE_SYSTEM_PROMPT: 7009,
  LISTING_ALL_IN_ONE_USER_PROMPT: 922,
  SEO_TITLE_SIMPLE_SYSTEM_PROMPT: 6984,
  SEO_TITLE_SIMPLE_USER_PROMPT: 1889,
};

/** Pre-S12 SEO defaults — for DB migration tests only. */
export const LEGACY_SEO_HASHES = {
  SEO_TITLE_SIMPLE_SYSTEM_PROMPT: 'ea7960fd6ac6498af523a41a473e5bbadde607b6dd83cf2a8410db9955bb2605',
  SEO_TITLE_SIMPLE_USER_PROMPT: 'f055a63390f458f674c9babd9ee3c909d114bf2a5608ac8e644a3d3365913be8',
};
