// Task module: the public interface (PADR-014, 051; CR-020). Tasks for staff, the automation `create_task` action and
// its guards, and the deadline tasks of a re-categorized template. Other modules use these, never the table.

export {
  type AdminAlert,
  type AdminAlertSink,
  adminAlertTasks,
  checkCreateTaskParams,
  createTaskAction,
  engineNoticeTasks,
  notifyStaffAction,
  registerTaskAutomation,
  registerTaskGuards,
  type TaskAutomationDeps,
} from './automation.ts';
export {
  ADMIN_ALERT_TASK_TYPE,
  type CreateTaskInput,
  cancelTask,
  completeTask,
  createTask,
  DEADLINE_TASK_TYPE,
  deadlineTasksForStricterTemplate,
  getTask,
  listTasks,
  reopenTask,
  StaleTaskVersion,
  type StricterTemplateInput,
  type TaskCtx,
  type TaskQuery,
  type TaskRecord,
  taskErasureHook,
  taskMergeMover,
  type UpdateTaskInput,
  updateTask,
} from './commands.ts';
// M11-11: this module's entity types in the tenant export (the composition root hands them to the export kind)
export { taskExportSources, taskRestoreSinks } from './export-sources.ts';
export { taskFeedRules } from './feed-rules.ts';
export {
  ensureTaskOverdueSweep,
  raiseOverdueTasks,
  registerTaskKinds,
  TASK_OVERDUE_CONSUMER,
  TASK_OVERDUE_EVERY_MS,
  TASK_OVERDUE_SWEEP_KIND,
  type TaskKindDeps,
} from './overdue.ts';
export { registerTaskPermissions } from './permissions.ts';
export { registerTaskRoutes, type TaskRouteDeps } from './routes.ts';
