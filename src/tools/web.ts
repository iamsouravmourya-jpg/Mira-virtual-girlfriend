import {
  HeadlessKnowledgeEngine,
  type CleanPageResult,
  type HeadlessKnowledgeConfig,
  type KnowledgeSearchResult,
} from '../core/www/knowledge-engine';

export type { CleanPageResult, HeadlessKnowledgeConfig, KnowledgeSearchResult };
export { HeadlessKnowledgeEngine };

/**
 * Thin desktop/server adapter exposing Ammu's headless WWW knowledge pipeline
 * without launching visible browser windows.
 */
export class WebKnowledgeService extends HeadlessKnowledgeEngine {
  constructor(cfg: HeadlessKnowledgeConfig = {}) {
    super(cfg);
  }
}
