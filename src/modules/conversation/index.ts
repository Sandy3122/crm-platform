// Conversation module: the public interface (PADR-014 amendment E; 05a:401, 406; 09:211, 309, 310). Threads with a
// person (linked to a Contact, held for staff, or detached by an erasure) and their logged message stubs. No channel
// logic and no sending (M4). Other modules use these, never the tables.

// M15-IX group C: the AI's automatic reply (the worker passes the one AI gateway and the one send path)
export {
  AI_AUTO_REPLY_KIND,
  type AiAutoReplyDeps,
  aiAutoReplyKind,
  aiReplyOrderingKey,
  hoursAllow,
  withinHours,
} from './ai-auto-reply.ts';
export { AI_LOG_PURGE_KIND, aiLogPurgeKind, ensureAiLogPurge } from './ai-log-purge.ts';
// M15-IX: the automatic sharing of new chats (the worker passes the real alert)
export { ATTACHMENT_EXPIRE_KIND, attachmentExpireKind, startsAsType } from './attachments.ts';
export { AUTO_ASSIGN_KIND, autoAssignAlert, autoAssignConversation } from './auto-assign.ts';
// M16-06: the 90-day deletion of a thread's click ids (the API registers the kind, the worker arms and runs it)
export {
  CHAT_CLICK_ID_PURGE_KIND,
  chatClickIdPurgeAlert,
  ensureChatClickIdPurge,
  registerConversationKinds,
} from './click-id-purge.ts';
export {
  type AssigneeCheck,
  assignConversation,
  type ConversationCtx,
  type ConversationFirstTouch,
  type ConversationIdentifiers,
  type ConversationQuery,
  type ConversationRecord,
  type CreateConversationInput,
  conversationErasureHook,
  conversationIdsOfContacts,
  conversationMergeMover,
  countOpenConversations,
  createConversation,
  fillThreadAd,
  getConversation,
  IDENTIFIER_MAX,
  type InboundMessageInput,
  joinConversationVisit,
  type LastMessage,
  type LaterAdClick,
  lastMessagesOf,
  listConversations,
  listConversationsOfContact,
  listMessages,
  type MessageQuery,
  type MessageStubRecord,
  markConversationSiteVisitor,
  type RecordedMessage,
  type RecordMessageInput,
  recordInboundMessage,
  recordMessageStub,
  recordReply,
  StaleConversationVersion,
  siteVisitorIdsOfContacts,
  threadsOfOthers,
  type UpdateConversationInput,
  updateConversation,
} from './commands.ts';
// M11-11: this module's entity types in the tenant export (the composition root hands them to the export kind)
export { conversationExportSources, conversationRestoreSinks } from './export-sources.ts';
export { conversationFeedRules } from './feed-rules.ts';
export {
  FOLDERS as INBOX_FOLDERS,
  PREVIEW_KEY,
  PREVIEW_TEMPLATE,
  previewParameters,
  RELEASED_ACTION,
  releaseChatsOf,
} from './inbox.ts';
export { registerConversationPermissions } from './permissions.ts';
export { unresolvedIdentityQueue } from './queues.ts';
export { inboxReady } from './ready.ts';
export { bodiesVisibleTo, type ConversationRouteDeps, registerConversationRoutes } from './routes.ts';
// M15-IX-5: the inbox search's bounds (the route reads the live values from the platform settings)
export { likeEscape, phoneDigits, SNIPPET_MAX, snippet } from './search.ts';
// M15-S7: the label of a lead made from a chat looks for an earlier chat of the same website visitor
export { earlierChatOfVisitor } from './visit.ts';
