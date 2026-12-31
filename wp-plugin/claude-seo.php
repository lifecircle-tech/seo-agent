<?php

/**
 * Plugin Name: Claude SEO Connector
 * Plugin URI:  https://github.com/your-org/seo-agent
 * Description: REST API endpoint for the Claude AI SEO agent to read and update page meta at scale, plus exposes Rank Math fields on standard post/page endpoints.
 * Version:     1.4.0
 * Author:      SEO Agent
 * License:     MIT
 * Text Domain: claude-seo
 */

if (! defined('ABSPATH')) {
	exit; // Prevent direct file access
}

// ── Rank Math meta keys ─────────────────────────────────────────────────
// Rank Math stores meta values in specific post meta rows. 
// Defining them here prevents hardcoding string keys across multiple features.
define('CLAUDE_SEO_RM_DESCRIPTION', 'rank_math_description');
define('CLAUDE_SEO_RM_TITLE',       'rank_math_title');
define('CLAUDE_SEO_RM_KEYWORD',     'rank_math_focus_keyword');
define('CLAUDE_SEO_CANONICAL_URL',  'rank_math_canonical_url');

// ── Agent role (v1.3, step 0 lock-down) ─────────────────────────────────
// The agent signs in as its own low-privilege user: role "Claude SEO Agent" with only
// read + claude_seo_manage. Administrators are still accepted during the switch; once every
// site has the new user, remove the admin application password.
define('CLAUDE_SEO_CAP',  'claude_seo_manage');
define('CLAUDE_SEO_ROLE', 'claude_seo_agent');

// Created on activation, and on load if missing (uploading a new version does not re-run activation).
register_activation_hook(__FILE__, 'claude_seo_add_role');
add_action('init', 'claude_seo_add_role');
function claude_seo_add_role() {
	if (! get_role(CLAUDE_SEO_ROLE)) {
		add_role(CLAUDE_SEO_ROLE, 'Claude SEO Agent', array('read' => true, CLAUDE_SEO_CAP => true));
	}
}

/**
 * The agent reads pages and posts through the core REST API with context=edit (raw title,
 * content, modified date), which needs the edit capabilities. Lend them to the agent role for
 * REST GET requests ONLY: a GET cannot change anything, and every write stays limited to the
 * claude-seo endpoints below (Rank Math meta and canonical only).
 */
add_filter('user_has_cap', 'claude_seo_lend_read_caps', 10, 4);
function claude_seo_lend_read_caps($allcaps, $caps, $args, $user) {
	if (empty($allcaps[CLAUDE_SEO_CAP]) || ! empty($allcaps['manage_options'])) {
		return $allcaps;
	}
	$is_rest = (defined('REST_REQUEST') && REST_REQUEST) || (isset($_SERVER['REQUEST_URI']) && strpos($_SERVER['REQUEST_URI'], '/wp-json/') !== false);
	$is_get  = isset($_SERVER['REQUEST_METHOD']) && strtoupper($_SERVER['REQUEST_METHOD']) === 'GET';
	if (! $is_rest || ! $is_get) {
		return $allcaps;
	}
	foreach (array('edit_posts', 'edit_pages', 'edit_others_posts', 'edit_others_pages', 'edit_published_posts', 'edit_published_pages', 'edit_private_posts', 'edit_private_pages', 'read_private_posts', 'read_private_pages') as $cap) {
		$allcaps[$cap] = true;
	}
	return $allcaps;
}

// ── Register REST routes & Fields ───────────────────────────────────────
add_action('rest_api_init', 'claude_seo_register_rest_functionality');

function claude_seo_register_rest_functionality() {

	// 1. Bulk Update Endpoint
	register_rest_route(
		'claude-seo/v1',
		'/bulk-meta-update',
		array(
			'methods'             => 'POST',
			'callback'            => 'claude_seo_bulk_meta_update',
			'permission_callback' => 'claude_seo_check_permission',
		)
	);

	// 2. Expose Rank Math Meta fields on default WP REST 'post' endpoint
	register_rest_field('post', 'rank_math_meta', [
		'get_callback' => function ($post_arr) {
			return [
				'description' => get_post_meta($post_arr['id'], CLAUDE_SEO_RM_DESCRIPTION, true),
				'title'       => get_post_meta($post_arr['id'], CLAUDE_SEO_RM_TITLE, true),
				'focus_keyword' => get_post_meta($post_arr['id'], CLAUDE_SEO_RM_KEYWORD, true),
				'canonical'		=> get_post_meta($post_arr['id'], CLAUDE_SEO_CANONICAL_URL, true),
			];
		},
		'schema' => null,
	]);

	// 3. Expose Rank Math Meta fields on default WP REST 'page' endpoint
	register_rest_field('page', 'rank_math_meta', [
		'get_callback' => function ($post_arr) {
			return [
				'description' => get_post_meta($post_arr['id'], CLAUDE_SEO_RM_DESCRIPTION, true),
				'title'       => get_post_meta($post_arr['id'], CLAUDE_SEO_RM_TITLE, true),
				'focus_keyword' => get_post_meta($post_arr['id'], CLAUDE_SEO_RM_KEYWORD, true),
				'canonical'		=> get_post_meta($post_arr['id'], CLAUDE_SEO_CANONICAL_URL, true),
			];
		},
		'schema' => null,
	]);

	// Register Routes to update page canonical url
	register_rest_route('claude-seo/v1', '/canonical/(?P<id>\d+)', [
		[
			'methods'             => WP_REST_Server::CREATABLE,
			'callback'            => 'update_canonical',
			'permission_callback' => 'claude_seo_check_permission',
			'args'                => [
				'canonical_url' => [
					'required' => true,
				],
			],
		],
		[
			'methods'             => WP_REST_Server::DELETABLE,
			'callback'            => 'delete_canonical',
			'permission_callback' => 'claude_seo_check_permission',
		],
	]);

	register_rest_route('claude-seo/v1', '/canonical/bulk', [
		'methods'             => WP_REST_Server::CREATABLE,
		'callback'            => 'bulk_update_canonical',
		'permission_callback' => 'claude_seo_check_permission',
	]);

	// v1.4 (step 9): JSON-LD stored per post / page, printed in <head> by claude_seo_print_schema.
	register_rest_route('claude-seo/v1', '/schema/(?P<id>\d+)', [
		[
			'methods'             => WP_REST_Server::CREATABLE,
			'callback'            => 'claude_seo_store_schema',
			'permission_callback' => 'claude_seo_check_permission',
		],
		[
			'methods'             => WP_REST_Server::DELETABLE,
			'callback'            => 'claude_seo_delete_schema',
			'permission_callback' => 'claude_seo_check_permission',
		],
	]);
}

// ── Permission check ───────────────────────────────────────────────────
function claude_seo_check_permission(WP_REST_Request $request) {
	// Require a valid WP REST nonce (sent as X-WP-Nonce header)
	// $nonce = $request->get_header( 'X-WP-Nonce' );
	// if ( ! $nonce || ! wp_verify_nonce( $nonce, 'wp_rest' ) ) {
	//  return new WP_Error(
	//      'invalid_nonce',
	//      __( 'Invalid or missing nonce.', 'claude-seo' ),
	//      array( 'status' => 403 )
	//  );
	// }

	// v1.3: the agent's own role (claude_seo_manage); administrators still accepted during the switch
	if (! current_user_can(CLAUDE_SEO_CAP) && ! current_user_can('manage_options')) {
		return new WP_Error(
			'rest_forbidden',
			__('You do not have permission to perform this action.', 'claude-seo'),
			array('status' => 403)
		);
	}

	return true;
}

// ── Bulk meta update handler ───────────────────────────────────────────
/**
 * POST /claude-seo/v1/bulk-meta-update
 *
 * Accepts a JSON array of { url, title, description } objects.
 * - title:       Updates the Rank Math SEO title only (v1.3: the WordPress post title is never changed).
 * - description: Updates the Rank Math meta description.
 * - status:      Ignored (v1.3). The page keeps its current status: a meta update never publishes
 *                a draft or unpublishes a live page. Older agents still send it; that is harmless.
 *
 * Returns: { updated: N, errors: [ { url, error } ] }
 */
function claude_seo_bulk_meta_update(WP_REST_Request $request) {
	$items = $request->get_json_params();

	if (! is_array($items) || empty($items)) {
		return new WP_Error(
			'invalid_payload',
			__('Request body must be a non-empty JSON array of {url, title, description} objects.', 'claude-seo'),
			array('status' => 400)
		);
	}

	$updated = 0;
	$errors  = array();

	foreach ($items as $item) {
		$url         = isset($item['url']) ? sanitize_text_field($item['url']) : null;
		$title       = isset($item['title']) ? sanitize_text_field($item['title']) : null;
		$description = isset($item['description']) ? sanitize_text_field($item['description']) : null;

		if (! $url) {
			$errors[] = array(
				'url'   => $url,
				'error' => 'Missing required field: url',
			);
			continue;
		}

		// Resolve WordPress post ID from URL
		$post_id = url_to_postid($url);
		if (! $post_id) {
			$errors[] = array(
				'url'   => $url,
				'error' => 'Page not found for URL: ' . $url,
			);
			continue;
		}

		// Rank Math SEO title only; the WordPress post title and status are never touched (v1.3)
		if ($title !== null && $title !== '') {
			update_post_meta($post_id, CLAUDE_SEO_RM_TITLE, $title);
		}

		// Rank Math meta description
		if ($description !== null && $description !== '') {
			update_post_meta($post_id, CLAUDE_SEO_RM_DESCRIPTION, $description);
		}

		clean_post_cache($post_id);
		$updated++;
	}

	return rest_ensure_response(
		array(
			'updated' => $updated,
			'errors'  => $errors,
		)
	);
}

function update_canonical(WP_REST_Request $request) {
	$post_id = (int) $request['id'];
	$post    = get_post($post_id);

	if (!$post) {
		return new WP_Error('not_found', 'Post not found', ['status' => 404]);
	}

	$canonical_url = trim((string) $request->get_param('canonical_url'));

	if (!empty($canonical_url) && !filter_var($canonical_url, FILTER_VALIDATE_URL)) {
		return new WP_Error('invalid_url', 'canonical_url is not a valid URL', ['status' => 400]);
	}

	$sanitized = $canonical_url ? esc_url_raw($canonical_url) : '';

	if (empty($sanitized)) {
		delete_post_meta($post_id, CLAUDE_SEO_CANONICAL_URL);
	} else {
		update_post_meta($post_id, CLAUDE_SEO_CANONICAL_URL, $sanitized);
	}

	clean_post_cache($post_id);

	return new WP_REST_Response([
		'success'       => true,
		'post_id'       => $post_id,
		'canonical_url' => $sanitized ?: null,
		'message'       => $sanitized
			? 'Canonical URL updated'
			: 'Canonical URL cleared, page will self-canonicalize',
	], 200);
}

function delete_canonical(WP_REST_Request $request) {
	$post_id = (int) $request['id'];
	$post    = get_post($post_id);

	if (!$post) {
		return new WP_Error('not_found', 'Post not found', ['status' => 404]);
	}

	delete_post_meta($post_id, CLAUDE_SEO_CANONICAL_URL);
	clean_post_cache($post_id);

	return new WP_REST_Response([
		'success' => true,
		'post_id' => $post_id,
		'message' => 'Canonical URL removed',
	], 200);
}

/**
 * Batch update, since a monitoring script will usually want to
 * push several changes at once rather than one HTTP call per page.
 */
function bulk_update_canonical(WP_REST_Request $request) {
	$items = $request->get_param('items');

	if (!is_array($items) || empty($items)) {
		return new WP_Error(
			'invalid_payload',
			'items must be a non-empty array of {id, canonical_url}',
			['status' => 400]
		);
	}

	$results = [];

	foreach ($items as $item) {
		if (!isset($item['id'])) {
			$results[] = ['id' => null, 'success' => false, 'error' => 'missing id'];
			continue;
		}

		$post_id = (int) $item['id'];
		$post    = get_post($post_id);

		if (!$post) {
			$results[] = ['id' => $post_id, 'success' => false, 'error' => 'post not found'];
			continue;
		}

		$canonical_url = isset($item['canonical_url']) ? trim((string) $item['canonical_url']) : '';

		if (!empty($canonical_url) && !filter_var($canonical_url, FILTER_VALIDATE_URL)) {
			$results[] = ['id' => $post_id, 'success' => false, 'error' => 'invalid url'];
			continue;
		}

		$sanitized = $canonical_url ? esc_url_raw($canonical_url) : '';

		if (empty($sanitized)) {
			delete_post_meta($post_id, CLAUDE_SEO_CANONICAL_URL);
		} else {
			update_post_meta($post_id, CLAUDE_SEO_CANONICAL_URL, $sanitized);
		}

		clean_post_cache($post_id);

		$results[] = [
			'id'            => $post_id,
			'success'       => true,
			'canonical_url' => $sanitized ?: null,
		];
	}

	return new WP_REST_Response(['results' => $results], 200);
}

// ── JSON-LD schema (v1.4, step 9) ──────────────────────────────────────
// The agent stores schema.org JSON-LD (for now FAQPage built from the live page's own questions) in the
// _seo_agent_schema meta. Only the meta changes: never the content, title or status.
define('CLAUDE_SEO_SCHEMA_META', '_seo_agent_schema');
define('CLAUDE_SEO_SCHEMA_MAX', 50000);

function claude_seo_store_schema(WP_REST_Request $request) {
	$id   = (int) $request['id'];
	$post = get_post($id);
	if (! $post || ! in_array($post->post_type, ['page', 'post'], true)) {
		return new WP_Error('not_found', 'Post not found', ['status' => 404]);
	}
	$params = $request->get_json_params();
	$schema = is_array($params) && isset($params['schema']) ? $params['schema'] : null;
	if (! is_array($schema) || ($schema['@context'] ?? '') !== 'https://schema.org' || empty($schema['@type'])) {
		return new WP_Error('invalid_schema', 'schema must be a schema.org JSON-LD object', ['status' => 400]);
	}
	$json = wp_json_encode($schema, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
	if (! $json || strlen($json) > CLAUDE_SEO_SCHEMA_MAX) {
		return new WP_Error('invalid_schema', 'schema is empty or too large', ['status' => 400]);
	}
	update_post_meta($id, CLAUDE_SEO_SCHEMA_META, wp_slash($json));
	return new WP_REST_Response(['id' => $id, 'stored' => true, 'type' => $schema['@type']], 200);
}

function claude_seo_delete_schema(WP_REST_Request $request) {
	$id = (int) $request['id'];
	delete_post_meta($id, CLAUDE_SEO_SCHEMA_META);
	return new WP_REST_Response(['id' => $id, 'deleted' => true], 200);
}

add_action('wp_head', 'claude_seo_print_schema', 30);
function claude_seo_print_schema() {
	if (! is_singular(['page', 'post'])) {
		return;
	}
	$json = get_post_meta(get_queried_object_id(), CLAUDE_SEO_SCHEMA_META, true);
	if (! is_string($json) || $json === '') {
		return;
	}
	$data = json_decode($json, true);
	if (! is_array($data) || ($data['@context'] ?? '') !== 'https://schema.org') {
		return;
	}
	// Re-encode (never echo the stored string as is) so nothing can break out of the script tag.
	echo "\n<script type=\"application/ld+json\">" . wp_json_encode($data, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_HEX_TAG | JSON_HEX_AMP) . "</script>\n";
}
