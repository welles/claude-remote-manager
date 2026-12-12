import { REVIEW_MESSAGE_PREFIX } from './reviews';

/**
 * What composed a message of the app, for its label in the conversation:
 * an independent review, the continuation after the usage limit or after a
 * repository was added, or else the PR automation. Read from the text; the
 * API's tests check its real texts against it.
 */
export function appMessageSource(text: string): string {
  if (text.startsWith(REVIEW_MESSAGE_PREFIX)) {
    return 'Review';
  }
  if (/^The usage limit of .* stopped your last turn/.test(text)) {
    return 'Usage limit';
  }
  if (/^The repository .+ is now available in this session/.test(text)) {
    return 'Added repository';
  }
  return 'PR automation';
}
