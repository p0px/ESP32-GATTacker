#include "replay.h"
#include "ble/ble.h"
#include "ble/GattAttackApp.h"
#include "esp_random.h"
#include "esp_timer.h"
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <strings.h>

/* One worker owns every BLE call and the cached setup. Callbacks only copy events.
 * There is no reconnect/retry of a write: an uncertain outcome requires a new run. */
typedef struct {
  esp_gattc_cb_event_t kind;
  esp_gatt_status_t status;
  uint16_t handle, conn, mtu, length;
  esp_gatt_if_t iface;
  bool notify;
  unsigned epoch;
  uint8_t value[REPLAY_VALUE_MAX];
} Event;
typedef struct { uint16_t handle, cccd; } Resolved;
typedef struct {
  char state[16], owner[8], id[49], mac[18], error[128];
  unsigned step, total;
  bool connected, active;
} Status;
static SemaphoreHandle_t mutex, released;
static QueueHandle_t events;
static TaskHandle_t worker;
static Status status = {.state = "idle"};
static uint32_t boot_id;
static ReplayProfile *pending, *cached;
static bool disconnect_requested;
static atomic_bool cancelled, callback_enabled, link_lost, overflow, service_changed;
static atomic_uint reply_epoch;
static esp_gatt_if_t iface = ESP_GATT_IF_NONE;
static uint16_t conn, mtu;
static uint8_t remote[6];
static uint8_t identity[6];
static Event inbox[16];
static unsigned inbox_count;
static uint16_t registered[REPLAY_STEP_MAX];
static unsigned registered_count;
static char recent[8][49];
static unsigned recent_index;
static int64_t deadline;

static void state(const char *s, unsigned step) {
  xSemaphoreTake(mutex, portMAX_DELAY);
  snprintf(status.state, sizeof(status.state), "%s", s);
  status.step = step;
  xSemaphoreGive(mutex);
}
static bool fail(char error[128], const char *message) {
  snprintf(error, 128, "%s", message); return false;
}
static void callback(esp_gattc_cb_event_t kind, esp_gatt_if_t gatt_if,
                     esp_ble_gattc_cb_param_t *p) {
  if (!atomic_load(&callback_enabled)) return;
  Event e = {.kind = kind, .iface = gatt_if};
  switch (kind) {
  case ESP_GATTC_REG_EVT: e.status = p->reg.status; break;
  case ESP_GATTC_OPEN_EVT:
    e.status = p->open.status; e.conn = p->open.conn_id; e.mtu = p->open.mtu; break;
  case ESP_GATTC_CFG_MTU_EVT: e.status = p->cfg_mtu.status; e.mtu = p->cfg_mtu.mtu; break;
  case ESP_GATTC_SEARCH_CMPL_EVT: e.status = p->search_cmpl.status; break;
  case ESP_GATTC_REG_FOR_NOTIFY_EVT:
    e.status = p->reg_for_notify.status; e.handle = p->reg_for_notify.handle; break;
  case ESP_GATTC_WRITE_CHAR_EVT: case ESP_GATTC_WRITE_DESCR_EVT:
    e.status = p->write.status; e.handle = p->write.handle; break;
  case ESP_GATTC_READ_CHAR_EVT: case ESP_GATTC_READ_DESCR_EVT:
    e.status = p->read.status; e.handle = p->read.handle; e.length = p->read.value_len;
    if (e.length > sizeof(e.value)) { atomic_store(&overflow, true); return; }
    if (e.length) memcpy(e.value, p->read.value, e.length);
    break;
  case ESP_GATTC_NOTIFY_EVT:
    e.epoch = atomic_load(&reply_epoch);
    e.handle = p->notify.handle; e.notify = p->notify.is_notify; e.length = p->notify.value_len;
    if (e.length > sizeof(e.value)) { atomic_store(&overflow, true); return; }
    if (e.length) memcpy(e.value, p->notify.value, e.length);
    break;
  case ESP_GATTC_DISCONNECT_EVT: atomic_store(&link_lost, true); return;
  case ESP_GATTC_SRVC_CHG_EVT: atomic_store(&service_changed, true); return;
  default: return;
  }
  if (xQueueSend(events, &e, 0) != pdTRUE) atomic_store(&overflow, true);
}
static bool health(char error[128]) {
  if (atomic_load(&cancelled)) return fail(error, "Cancelled; any already sent writes remain applied");
  if (atomic_load(&link_lost)) return fail(error, "Device disconnected; replay was not retried");
  if (atomic_load(&overflow)) return fail(error, "Reply buffer overflow; outcome may be incomplete");
  if (atomic_load(&service_changed)) return fail(error, "Device services changed; replay again to rediscover");
  if (esp_timer_get_time() > deadline) return fail(error, "Replay exceeded 120 seconds");
  return true;
}
static bool save_notification(const Event *e, char error[128]) {
  if (e->epoch != atomic_load(&reply_epoch)) return true;
  if (inbox_count == 16) return fail(error, "Too many unread notifications");
  inbox[inbox_count++] = *e; return true;
}
static void new_reply_window(void) {
  /* Replies already queued before this operation cannot acknowledge it. Keep
   * callbacks enabled so an update arriving before the write ACK is retained. */
  atomic_fetch_add(&reply_epoch, 1);
  inbox_count = 0;
}
static bool wait_event(esp_gattc_cb_event_t kind, uint16_t handle, uint32_t ms,
                       Event *out, char error[128]) {
  int64_t until = esp_timer_get_time() + (int64_t)ms * 1000;
  while (health(error)) {
    Event e;
    if (esp_timer_get_time() >= until) return fail(error, "Device reply timed out; replay was not retried");
    if (xQueueReceive(events, &e, pdMS_TO_TICKS(20)) != pdTRUE) continue;
    if (e.kind == ESP_GATTC_NOTIFY_EVT) {
      if (!save_notification(&e, error)) return false;
    } else if (e.kind == kind && (!handle || e.handle == handle)) {
      if (e.status != ESP_GATT_OK) {
        snprintf(error, 128, "GATT operation failed (0x%02x); no retry", e.status); return false;
      }
      if (out) *out = e;
      return true;
    }
  }
  return false;
}
static esp_bt_uuid_t uuid(const char *s) {
  esp_bt_uuid_t u = {0};
  size_t n = strlen(s);
  if (n == 4) { u.len = ESP_UUID_LEN_16; u.uuid.uuid16 = strtoul(s, NULL, 16); }
  else if (n == 8) { u.len = ESP_UUID_LEN_32; u.uuid.uuid32 = strtoul(s, NULL, 16); }
  else {
    u.len = ESP_UUID_LEN_128;
    unsigned j = 16;
    for (unsigned i = 0; s[i];) {
      if (s[i] == '-') { i++; continue; }
      char h[3] = {s[i], s[i + 1], 0};
      u.uuid.uuid128[--j] = strtoul(h, NULL, 16); i += 2;
    }
  }
  return u;
}
static void teardown(void) {
  if (!gatt_replay_owned()) return;
  atomic_store(&callback_enabled, false);
  if (iface != ESP_GATT_IF_NONE) esp_ble_gattc_close(iface, conn);
  ble_stack_deinit(false); /* Cancels pending opens before relinquishing the radio. */
  iface = ESP_GATT_IF_NONE;
  xQueueReset(events); inbox_count = 0; registered_count = 0;
  free(cached); cached = NULL;
  xSemaphoreTake(mutex, portMAX_DELAY);
  status.connected = false;
  xSemaphoreGive(mutex);
  gatt_replay_release();
}
static bool connect_device(const char *mac, char error[128]) {
  gatt_parse_mac(mac, remote);
  esp_ble_addr_type_t type = BLE_ADDR_TYPE_PUBLIC;
  bool found = false;
  for (int i = 0; i < device_count; i++) if (!memcmp(devices[i].bd_addr, remote, 6)) {
    type = devices[i].address_type; found = true; break;
  }
  if (!found) return fail(error, "Scan and choose the device before replaying");
  /* A previous proxy session can have overridden the BT address. Restore our own identity. */
  if (esp_iface_mac_addr_set(identity, ESP_MAC_BT) != ESP_OK || !ble_stack_init())
    return fail(error, "Bluetooth initialization failed");
  atomic_store(&callback_enabled, true);
  atomic_store(&link_lost, false); atomic_store(&overflow, false); atomic_store(&service_changed, false);
  Event e;
  if (esp_ble_gattc_register_callback(callback) != ESP_OK ||
      esp_ble_gattc_app_register(1) != ESP_OK ||
      !wait_event(ESP_GATTC_REG_EVT, 0, 5000, &e, error)) return false;
  iface = e.iface;
  esp_ble_gatt_set_local_mtu(247);
  if (esp_ble_gattc_open(iface, remote, type, true) != ESP_OK)
    return fail(error, "Connection could not be started");
  if (!wait_event(ESP_GATTC_OPEN_EVT, 0, 15000, &e, error)) return false;
  conn = e.conn; mtu = e.mtu >= 23 ? e.mtu : 23;
  xSemaphoreTake(mutex, portMAX_DELAY); status.connected = true; xSemaphoreGive(mutex);
  if (esp_ble_gattc_send_mtu_req(iface, conn) != ESP_OK ||
      !wait_event(ESP_GATTC_CFG_MTU_EVT, 0, 5000, &e, error)) return false;
  mtu = e.mtu;
  state("discovering", 0);
  if (esp_ble_gattc_search_service(iface, conn, NULL) != ESP_OK)
    return fail(error, "Service discovery could not start");
  return wait_event(ESP_GATTC_SEARCH_CMPL_EVT, 0, 15000, NULL, error);
}
static bool resolve(const ReplayStep *s, Resolved *r, char error[128]) {
  if (s->op == ReplayDelay) return true;
  esp_bt_uuid_t service = uuid(s->service), characteristic = uuid(s->characteristic);
  esp_gattc_service_elem_t services[2]; uint16_t count = 2;
  if (esp_ble_gattc_get_service(iface, conn, &service, services, &count, 0) != ESP_GATT_OK || count != 1)
    return fail(error, "Service missing or UUID is ambiguous");
  esp_gattc_char_elem_t chars[2]; count = 2;
  if (esp_ble_gattc_get_char_by_uuid(iface, conn, services[0].start_handle, services[0].end_handle,
                                    characteristic, chars, &count) != ESP_GATT_OK || count != 1)
    return fail(error, "Characteristic missing or UUID is ambiguous");
  r->handle = chars[0].char_handle;
  unsigned required = s->op == ReplaySubscribe ? ((s->mode & 1 ? ESP_GATT_CHAR_PROP_BIT_NOTIFY : 0) |
      (s->mode & 2 ? ESP_GATT_CHAR_PROP_BIT_INDICATE : 0)) : s->op == ReplayRead ? ESP_GATT_CHAR_PROP_BIT_READ :
      s->op == ReplayWrite ? (s->mode == 1 ? ESP_GATT_CHAR_PROP_BIT_WRITE : ESP_GATT_CHAR_PROP_BIT_WRITE_NR) : 0;
  if (!s->descriptor[0] && (chars[0].properties & required) != required)
    return fail(error, "Device does not support the requested operation");
  if (s->op == ReplaySubscribe || s->descriptor[0]) {
    esp_bt_uuid_t d = uuid(s->op == ReplaySubscribe ? "2902" : s->descriptor);
    esp_gattc_descr_elem_t desc[2]; count = 2;
    if (esp_ble_gattc_get_descr_by_char_handle(iface, conn, r->handle, d, desc, &count) != ESP_GATT_OK || count != 1)
      return fail(error, "Descriptor missing or UUID is ambiguous");
    if (s->op == ReplaySubscribe) r->cccd = desc[0].handle;
    else r->handle = desc[0].handle;
  }
  if (s->op == ReplayWrite && s->length > mtu - 3)
    return fail(error, "Write exceeds the live MTU; long writes are unsupported");
  return true;
}
static bool matches(const ReplayStep *s, const Event *e, uint16_t handle) {
  return e->handle == handle && e->notify == (s->mode == 1) &&
      (!s->has_value || (s->length == e->length && !memcmp(s->value, e->value, s->length)));
}
static bool execute(const ReplayStep *s, const Resolved *r, bool keep_delay_updates, char error[128]) {
  if (!health(error)) return false;
  if (s->op == ReplayExpect || s->op == ReplayDelay) {
    int64_t until = esp_timer_get_time() + (int64_t)s->ms * 1000;
    for (;;) {
      if (!health(error)) return false;
      if (s->op == ReplayExpect) for (unsigned i = 0; i < inbox_count; i++) {
        if (!matches(s, &inbox[i], r->handle)) continue;
        memmove(inbox + i, inbox + i + 1, (--inbox_count - i) * sizeof(Event)); return true;
      }
      if (esp_timer_get_time() >= until)
        return s->op == ReplayDelay || fail(error, "Expected device reply was not received");
      Event e;
      if (xQueueReceive(events, &e, pdMS_TO_TICKS(20)) == pdTRUE && e.kind == ESP_GATTC_NOTIFY_EVT &&
          (s->op == ReplayExpect || keep_delay_updates) &&
          !save_notification(&e, error)) return false;
    }
  }
  if (s->op == ReplaySubscribe) {
    bool known = false;
    for (unsigned i = 0; i < registered_count; i++) known |= registered[i] == r->handle;
    if (!known) {
      if (registered_count == REPLAY_STEP_MAX) return fail(error, "Too many subscriptions");
      if (esp_ble_gattc_register_for_notify(iface, remote, r->handle) != ESP_OK ||
          !wait_event(ESP_GATTC_REG_FOR_NOTIFY_EVT, r->handle, s->ms, NULL, error)) return false;
      registered[registered_count++] = r->handle;
    }
    uint8_t cccd[2] = {s->mode, 0};
    new_reply_window();
    if (esp_ble_gattc_write_char_descr(iface, conn, r->cccd, 2, cccd, ESP_GATT_WRITE_TYPE_RSP,
                                      ESP_GATT_AUTH_REQ_NONE) != ESP_OK) return fail(error, "Subscription write could not be queued");
    return wait_event(ESP_GATTC_WRITE_DESCR_EVT, r->cccd, s->ms, NULL, error);
  }
  if (s->op == ReplayRead) {
    new_reply_window();
    esp_err_t sent = s->descriptor[0] ? esp_ble_gattc_read_char_descr(iface, conn, r->handle, ESP_GATT_AUTH_REQ_NONE) :
        esp_ble_gattc_read_char(iface, conn, r->handle, ESP_GATT_AUTH_REQ_NONE);
    if (sent != ESP_OK) return fail(error, "Read could not be queued");
    Event e;
    if (!wait_event(s->descriptor[0] ? ESP_GATTC_READ_DESCR_EVT : ESP_GATTC_READ_CHAR_EVT,
                    r->handle, s->ms, &e, error)) return false;
    if (s->has_value && (s->length != e.length || memcmp(s->value, e.value, s->length)))
      return fail(error, "Read response did not match the expected value");
    return true;
  }
  esp_gatt_write_type_t type = s->mode == 1 ? ESP_GATT_WRITE_TYPE_RSP : ESP_GATT_WRITE_TYPE_NO_RSP;
  new_reply_window();
  esp_err_t sent = s->descriptor[0] ? esp_ble_gattc_write_char_descr(iface, conn, r->handle, s->length,
      (uint8_t *)s->value, type, ESP_GATT_AUTH_REQ_NONE) : esp_ble_gattc_write_char(iface, conn, r->handle,
      s->length, (uint8_t *)s->value, type, ESP_GATT_AUTH_REQ_NONE);
  if (sent != ESP_OK) return fail(error, "Write could not be queued; no retry");
  return wait_event(s->descriptor[0] ? ESP_GATTC_WRITE_DESCR_EVT : ESP_GATTC_WRITE_CHAR_EVT,
                     r->handle, s->ms, NULL, error);
}
static bool action_subscribes(const ReplayProfile *p) {
  for (unsigned i=p->setup_count; i<p->count; i++)
    if (p->steps[i].op==ReplaySubscribe) return true;
  return false;
}
static void task(void *unused) {
  (void)unused;
  for (;;) {
    ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(100));
    xSemaphoreTake(mutex, portMAX_DELAY);
    ReplayProfile *p = pending; pending = NULL;
    bool disconnect = disconnect_requested;
    char mac[18]; strcpy(mac, status.mac);
    xSemaphoreGive(mutex);
    if (disconnect) {
      teardown();
      xSemaphoreTake(mutex, portMAX_DELAY); disconnect_requested = false; xSemaphoreGive(mutex);
      xSemaphoreGive(released); continue;
    }
    if (!p) continue;
    deadline = esp_timer_get_time() + 120000000;
    char error[128] = "Bluetooth operation could not start";
    Resolved resolved[REPLAY_STEP_MAX] = {0};
    uint8_t requested[6]; gatt_parse_mac(mac, requested);
    bool reuse = cached && !atomic_load(&link_lost) && !atomic_load(&service_changed) &&
        !action_subscribes(cached) && !action_subscribes(p) &&
        cached->setup_count == p->setup_count && !memcmp(cached->steps, p->steps, p->setup_count * sizeof(ReplayStep)) &&
        !memcmp(remote, requested, 6);
    if (cached && !reuse) { teardown(); if (!gatt_replay_claim()) { fail(error, "Radio became busy"); goto finished; } }
    bool ok = reuse || connect_device(mac, error);
    if (ok) for (unsigned i = 0; i < p->count; i++) if (!resolve(&p->steps[i], &resolved[i], error)) { ok = false; break; }
    inbox_count = 0;
    /* Discard unsolicited traffic from an earlier run only after validating all selectors. */
    if (ok) { Event old; while (xQueueReceive(events, &old, 0) == pdTRUE) {} atomic_store(&overflow, false); }
    if (ok) for (unsigned i = reuse ? p->setup_count : 0; i < p->count; i++) {
      state(p->steps[i].op == ReplayExpect ? "waiting" : i < p->setup_count ? "setup" : "sending", i + 1);
      unsigned next=i+1;
      while (next<p->count && p->steps[next].op==ReplayDelay) next++;
      bool keep_updates=next<p->count && p->steps[next].op==ReplayExpect;
      if (!execute(&p->steps[i], &resolved[i], keep_updates, error)) { ok = false; break; }
    }
    if (ok) {
      free(cached); cached = p; p = NULL;
      xSemaphoreTake(mutex, portMAX_DELAY);
      strcpy(status.state, "completed"); status.error[0] = 0; status.active = false;
      xSemaphoreGive(mutex);
      continue;
    }
finished:
    teardown(); free(p);
    xSemaphoreTake(mutex, portMAX_DELAY);
    strcpy(status.state, atomic_load(&cancelled) ? "cancelled" : "failed");
    snprintf(status.error, sizeof(status.error), "%s", error); status.active = false;
    xSemaphoreGive(mutex);
  }
}
void replay_init(void) {
  mutex = xSemaphoreCreateMutex(); released = xSemaphoreCreateBinary();
  events = xQueueCreate(24, sizeof(Event)); boot_id = esp_random();
  ESP_ERROR_CHECK(esp_read_mac(identity, ESP_MAC_BT));
  ESP_ERROR_CHECK(mutex && released && events ? ESP_OK : ESP_ERR_NO_MEM);
  ESP_ERROR_CHECK(xTaskCreate(task, "replay", 6144, NULL, 3, &worker) == pdPASS ? ESP_OK : ESP_ERR_NO_MEM);
}
cJSON *replay_status(void) {
  xSemaphoreTake(mutex, portMAX_DELAY); Status s = status; xSemaphoreGive(mutex);
  cJSON *j = cJSON_CreateObject();
  cJSON_AddNumberToObject(j, "version", 1); cJSON_AddStringToObject(j, "capability", "replay_v1");
  cJSON_AddNumberToObject(j, "boot_id", boot_id); cJSON_AddStringToObject(j, "state", s.state);
  cJSON_AddStringToObject(j, "owner", s.owner); cJSON_AddStringToObject(j, "request_id", s.id);
  cJSON_AddStringToObject(j, "mac", s.mac); cJSON_AddBoolToObject(j, "connected", s.connected && !atomic_load(&link_lost));
  cJSON_AddNumberToObject(j, "step", s.step); cJSON_AddNumberToObject(j, "total", s.total);
  if (!strcmp(s.state, "completed")) cJSON_AddStringToObject(j, "result", "sequence_completed");
  else cJSON_AddNullToObject(j, "result");
  if (*s.error) cJSON_AddStringToObject(j, "error", s.error); else cJSON_AddNullToObject(j, "error");
  return j;
}
bool replay_run(const char *owner, const char *id, const char *mac, const cJSON *json, char error[128]) {
  if (!replay_request_id(id) || !gatt_parse_mac(mac, NULL)) return fail(error, "Invalid run id or target address");
  ReplayProfile *p = replay_profile_parse(json, error);
  if (!p) return false;
  xSemaphoreTake(mutex, portMAX_DELAY);
  for (unsigned i = 0; i < 8; i++) if (!strcmp(recent[i], id)) {
    free(p); xSemaphoreGive(mutex); return fail(error, "Run id already used; query status before starting a new run");
  }
  if (status.active || disconnect_requested) { free(p); xSemaphoreGive(mutex); return fail(error, "Another replay is running"); }
  if (!gatt_replay_owned() && !gatt_replay_claim()) { free(p); xSemaphoreGive(mutex); return fail(error, "Radio busy; stop the proxy or wait for scanning"); }
  strcpy(recent[recent_index++ % 8], id);
  snprintf(status.owner, sizeof(status.owner), "%s", owner);
  strcpy(status.id, id); strcpy(status.mac, mac); strcpy(status.state, "connecting");
  status.error[0] = 0; status.step = 0; status.total = p->count; status.active = true;
  atomic_store(&cancelled, false); pending = p;
  xSemaphoreGive(mutex); xTaskNotifyGive(worker); return true;
}
bool replay_cancel(const char *owner, const char *id, char error[128]) {
  xSemaphoreTake(mutex, portMAX_DELAY);
  bool match = id && !strcmp(id, status.id) && !strcmp(owner, status.owner);
  if (match && status.active) atomic_store(&cancelled, true);
  xSemaphoreGive(mutex);
  return match || fail(error, "This run belongs to another controller or request");
}
bool replay_disconnect(const char *owner, const char *id, char error[128]) {
  (void)owner;
  xSemaphoreTake(mutex, portMAX_DELAY);
  if (status.active || disconnect_requested || (id && *id && strcmp(id, status.id))) {
    xSemaphoreGive(mutex); return fail(error, "Cancel the active replay before disconnecting");
  }
  if (!gatt_replay_owned()) { xSemaphoreGive(mutex); return true; }
  while (xSemaphoreTake(released, 0) == pdTRUE) {}
  disconnect_requested = true;
  xSemaphoreGive(mutex); xTaskNotifyGive(worker);
  if (xSemaphoreTake(released, pdMS_TO_TICKS(5000)) != pdTRUE) return fail(error, "Disconnect is still in progress");
  return true;
}
bool replay_prepare_scan(void) {
  if (!mutex || !gatt_replay_owned()) return true;
  char error[128]; return replay_disconnect("", NULL, error);
}
