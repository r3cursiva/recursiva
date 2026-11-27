ALTER TABLE "account_settings" ALTER COLUMN "updated_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "account_settings" ALTER COLUMN "updated_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "api_token" ALTER COLUMN "granted_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "api_token" ALTER COLUMN "created_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "api_token" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "api_token" ALTER COLUMN "last_used_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "api_token" ALTER COLUMN "expires_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "api_token" ALTER COLUMN "revoked_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "applied_tx" ALTER COLUMN "created_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "applied_tx" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "attachment" ALTER COLUMN "created_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "attachment" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "blob" ALTER COLUMN "created_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "blob" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "comment" ALTER COLUMN "created_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "comment" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "comment" ALTER COLUMN "edited_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "comment" ALTER COLUMN "deleted_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "cycle" ALTER COLUMN "created_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "cycle" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "cycle" ALTER COLUMN "completed_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "decision" ALTER COLUMN "answered_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "decision" ALTER COLUMN "created_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "decision" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "decision_rule" ALTER COLUMN "created_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "decision_rule" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "document" ALTER COLUMN "updated_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "document" ALTER COLUMN "updated_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "document_version" ALTER COLUMN "created_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "document_version" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "email_change" ALTER COLUMN "created_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "email_change" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "email_change" ALTER COLUMN "expires_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "email_revert" ALTER COLUMN "created_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "email_revert" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "email_revert" ALTER COLUMN "expires_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "github_delivery" ALTER COLUMN "created_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "github_delivery" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "github_installation" ALTER COLUMN "suspended_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "github_installation" ALTER COLUMN "created_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "github_installation" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "github_link" ALTER COLUMN "at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "github_link" ALTER COLUMN "created_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "github_link" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "github_pull" ALTER COLUMN "updated_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "github_repo" ALTER COLUMN "last_delivery_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "github_repo" ALTER COLUMN "last_error_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "inbox_mark" ALTER COLUMN "snoozed_until" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "inbox_mark" ALTER COLUMN "updated_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "inbox_mark" ALTER COLUMN "updated_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "invite" ALTER COLUMN "created_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "invite" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "invite" ALTER COLUMN "expires_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "invite" ALTER COLUMN "accepted_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "invite" ALTER COLUMN "revoked_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "issue" ALTER COLUMN "created_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "issue" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "issue" ALTER COLUMN "updated_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "issue" ALTER COLUMN "updated_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "issue" ALTER COLUMN "completed_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "issue" ALTER COLUMN "archived_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "issue" ALTER COLUMN "deleted_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "login_code" ALTER COLUMN "created_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "login_code" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "login_code" ALTER COLUMN "expires_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "login_failure" ALTER COLUMN "at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "login_failure" ALTER COLUMN "at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "notify_outbox" ALTER COLUMN "due_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "notify_outbox" ALTER COLUMN "created_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "notify_outbox" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "notify_outbox" ALTER COLUMN "done_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "passkey" ALTER COLUMN "created_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "passkey" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "passkey" ALTER COLUMN "last_used_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "project" ALTER COLUMN "created_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "project" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "project" ALTER COLUMN "archived_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "project_order" ALTER COLUMN "updated_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "project_order" ALTER COLUMN "updated_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "push_device" ALTER COLUMN "created_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "push_device" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "push_device" ALTER COLUMN "sent_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "reaction" ALTER COLUMN "created_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "reaction" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "run" ALTER COLUMN "lease_until" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "run" ALTER COLUMN "created_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "run" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "run" ALTER COLUMN "ended_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "saved_view" ALTER COLUMN "created_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "saved_view" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "saved_view" ALTER COLUMN "updated_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "saved_view" ALTER COLUMN "updated_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "saved_view" ALTER COLUMN "deleted_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "session" ALTER COLUMN "created_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "session" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "session" ALTER COLUMN "last_seen_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "session" ALTER COLUMN "last_seen_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "session" ALTER COLUMN "expires_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "sign_in_device" ALTER COLUMN "created_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "sign_in_device" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "sign_in_device" ALTER COLUMN "last_seen_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "sign_in_device" ALTER COLUMN "last_seen_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "sync_action" ALTER COLUMN "created_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "sync_action" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "telegram_chat" ALTER COLUMN "linked_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "telegram_chat" ALTER COLUMN "linked_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "telegram_chat" ALTER COLUMN "error_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "telegram_chat" ALTER COLUMN "muted_until" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "telegram_code" ALTER COLUMN "expires_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "telegram_group" ALTER COLUMN "linked_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "telegram_group" ALTER COLUMN "linked_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "telegram_group" ALTER COLUMN "error_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "telegram_group_code" ALTER COLUMN "expires_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "user_picture" ALTER COLUMN "created_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "user_picture" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "view_pin" ALTER COLUMN "updated_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "view_pin" ALTER COLUMN "updated_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "waitlist" ALTER COLUMN "created_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "waitlist" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "waitlist" ALTER COLUMN "admitted_at" SET DATA TYPE timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "waitlist" ALTER COLUMN "used_at" SET DATA TYPE timestamp(3) with time zone;