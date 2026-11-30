// Consumed by the analytics collector (later Phase 1 tasks); exported ahead of its first importer.

/**
 * Generalize URL path to a pattern (remove IDs, keep structure)
 * Example: /product/12345/details becomes /product/star/details
 */
export function generalizeUrlPath(url: string): string {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname;
    
    // Replace numeric IDs with *
    // Replace UUIDs with *
    // Replace long alphanumeric strings with *
    return path
      .replace(/\/\d+/g, '/*')                          // /123 -> /*
      .replace(/\/[a-f0-9-]{36}/gi, '/*')              // UUIDs
      .replace(/\/[a-zA-Z0-9]{20,}/g, '/*')            // Long IDs
      .replace(/\?.*$/, '');                            // Remove query string
  } catch {
    return '/*';
  }
}
