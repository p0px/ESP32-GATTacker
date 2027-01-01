#pragma once
#include "replay_profile.h"
#include "esp_http_server.h"
void replay_init(void);
bool replay_run(const char *owner, const char *id, const char *mac, const cJSON *profile, char error[128]);
bool replay_cancel(const char *owner, const char *id, char error[128]);
bool replay_disconnect(const char *owner, const char *id, char error[128]);
bool replay_prepare_scan(void);
cJSON *replay_status(void);
esp_err_t replay_http_register(httpd_handle_t server);
bool replay_wire_command(uint16_t id, char **fields, size_t count);
void replay_wire_expire(void);
