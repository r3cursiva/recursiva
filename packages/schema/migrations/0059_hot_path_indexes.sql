CREATE INDEX "inbox_mark_issue_id_index" ON "inbox_mark" USING btree ("issue_id");--> statement-breakpoint
CREATE INDEX "issue_cycle_idx" ON "issue" USING btree ("cycle_id") WHERE "issue"."cycle_id" is not null;--> statement-breakpoint
CREATE INDEX "issue_created_by_id_created_at_index" ON "issue" USING btree ("created_by_id","created_at");--> statement-breakpoint
CREATE INDEX "issue_trash_idx" ON "issue" USING btree ("deleted_at","id") WHERE "issue"."deleted_at" is not null;--> statement-breakpoint
CREATE INDEX "label_project_id_index" ON "label" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "member_user_id_index" ON "member" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "sync_action_settings_project_idx" ON "sync_action" USING btree ("workspace_id",("data" ->> 'projectId')) WHERE "sync_action"."model" in ('Label', 'WorkflowState') and "sync_action"."action" in ('I', 'D');--> statement-breakpoint
CREATE INDEX "telegram_chat_chat_id_index" ON "telegram_chat" USING btree ("chat_id");--> statement-breakpoint
CREATE INDEX "user_email_lower_idx" ON "user" USING btree (lower("email"));