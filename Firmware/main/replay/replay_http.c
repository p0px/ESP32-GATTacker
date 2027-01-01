#include "replay.h"
#include "control_http.h"
#include <stdlib.h>
#include <string.h>

static esp_err_t status_http(httpd_req_t *req) {
  /* Remote follows the board's local web controls on AP and station addresses.
   * Reject cross-origin requests; Wi-Fi settings and MCP keep their own grants. */
  if (!control_origin(req)) return control_error(req, "403 Forbidden", "Access denied");
  return control_json(req, replay_status());
}
static esp_err_t control(httpd_req_t *req) {
  if (!control_origin(req)) return control_error(req, "403 Forbidden", "Access denied");
  char type[64];
  if (!req->content_len || req->content_len > REPLAY_FILE_MAX + 256 ||
      httpd_req_get_hdr_value_str(req, "Content-Type", type, sizeof(type)) != ESP_OK ||
      (strcmp(type, "application/json") && strcmp(type, "application/json; charset=utf-8")))
    return control_error(req, "400 Bad Request", "Expected a bounded JSON request");
  char *body = calloc(1, req->content_len + 1);
  if (!body) return control_error(req, "503 Service Unavailable", "Out of memory");
  size_t used = 0;
  while (used < req->content_len) {
    int n = httpd_req_recv(req, body + used, req->content_len - used);
    if (n <= 0) { free(body); return control_error(req, "400 Bad Request", "Incomplete request"); }
    used += n;
  }
  cJSON *j = replay_json_safe(body, used) ? cJSON_ParseWithOpts(body, NULL, true) : NULL;
  free(body);
  if (!cJSON_IsObject(j)) { cJSON_Delete(j); return control_error(req, "400 Bad Request", "Invalid JSON request"); }
  const cJSON *id = cJSON_GetObjectItemCaseSensitive(j, "request_id");
  const char *rid = cJSON_IsString(id) ? id->valuestring : NULL;
  char error[128] = "Invalid request";
  bool ok = false;
  if (!strcmp(req->uri, "/api/replay/run")) {
    const cJSON *mac = cJSON_GetObjectItemCaseSensitive(j, "mac");
    const cJSON *profile = cJSON_GetObjectItemCaseSensitive(j, "profile");
    char *serialized = cJSON_PrintUnformatted(profile);
    if (serialized && strlen(serialized) <= REPLAY_FILE_MAX)
      ok = replay_run("web", rid, cJSON_IsString(mac) ? mac->valuestring : NULL, profile, error);
    free(serialized);
  } else if (!strcmp(req->uri, "/api/replay/cancel")) ok = replay_cancel("web", rid, error);
  else ok = replay_disconnect("web", rid, error);
  cJSON_Delete(j);
  if (!ok) return control_error(req, "409 Conflict", error);
  httpd_resp_set_status(req, "202 Accepted");
  return control_json(req, replay_status());
}
esp_err_t replay_http_register(httpd_handle_t server) {
  const httpd_uri_t routes[] = {
    {.uri="/api/replay/status", .method=HTTP_GET, .handler=status_http},
    {.uri="/api/replay/run", .method=HTTP_POST, .handler=control},
    {.uri="/api/replay/cancel", .method=HTTP_POST, .handler=control},
    {.uri="/api/replay/disconnect", .method=HTTP_POST, .handler=control},
  };
  for (unsigned i=0; i<sizeof(routes)/sizeof(*routes); i++) {
    esp_err_t result = httpd_register_uri_handler(server, &routes[i]);
    if (result != ESP_OK) return result;
  }
  return ESP_OK;
}
