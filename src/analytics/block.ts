// Consumed by the analytics collector (later Phase 1 tasks); exported ahead of its first importer.

/**
 * Detect if request was blocked and what type
 */
export function detectBlockType(statusCode?: number, errorMessage?: string): string | undefined {
  if (!statusCode && !errorMessage) return undefined;
  
  if (statusCode === 403) return '403';
  if (statusCode === 429) return '429';
  if (statusCode === 503) return '503';
  if (statusCode && statusCode >= 400) return `${statusCode}`;
  
  const msg = errorMessage?.toLowerCase() || '';
  if (msg.includes('captcha')) return 'captcha';
  if (msg.includes('timeout')) return 'timeout';
  if (msg.includes('blocked')) return 'blocked';
  if (msg.includes('rate limit')) return '429';
  
  return undefined;
}
