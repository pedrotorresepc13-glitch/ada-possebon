DROP TABLE ada.email_watch;
DROP TABLE ada.email_action;
UPDATE ada.integration_account SET sending_enabled=false WHERE sending_enabled;
ALTER TABLE ada.integration_account DROP CONSTRAINT integration_account_sending_enabled_check;
ALTER TABLE ada.integration_account ADD CONSTRAINT integration_account_sending_enabled_check CHECK (sending_enabled=false);
