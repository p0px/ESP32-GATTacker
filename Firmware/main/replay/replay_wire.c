#include "replay.h"
#include "replay_capture.h"
#include "esp_heap_caps.h"
#include "uart/uart_bridge.h"
#include "uart/uart_bridge_internal.h"
#include "capture_codec.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* The UART command task owns this bounded upload. A file is never executable
 * until all bytes have arrived and the complete profile passes validation. */
static char *upload;
static char token[49];
static uint32_t length, used;
static TickType_t touched;
static cJSON *profile;
static bool capture;
static char capture_name[64];
static ReplayConnection connections[REPLAY_CONNECTION_MAX];
static unsigned connection_count;
static void clear(void) {
  free(upload); upload = NULL; cJSON_Delete(profile); profile = NULL;
  token[0] = 0; length = used = 0;
  capture=false; connection_count=0;
}
static void report(void) {
  cJSON *j = replay_status();
  if (!j) return;
  #define S(k) cJSON_GetObjectItemCaseSensitive(j,k)->valuestring
  #define N(k) cJSON_GetObjectItemCaseSensitive(j,k)->valueint
  char line[384];
  const cJSON *error = cJSON_GetObjectItemCaseSensitive(j, "error");
  snprintf(line, sizeof(line), "replay_status\t%.0f\t%s\t%s\t%s\t%s\t%d\t%d\t%d\t%s",
      cJSON_GetObjectItemCaseSensitive(j,"boot_id")->valuedouble, S("state"), S("owner"),
      S("request_id"), S("mac"), cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(j,"connected")),
      N("step"), N("total"), cJSON_IsString(error) ? error->valuestring : "");
  uart_bridge_event(line); cJSON_Delete(j);
  #undef S
  #undef N
}
void replay_wire_expire(void) {
  if (upload && xTaskGetTickCount()-touched>pdMS_TO_TICKS(60000)) clear();
}
bool replay_wire_command(uint16_t id, char **f, size_t n) {
  if (strncmp(f[0], "replay_", 7)) return false;
  replay_wire_expire();
  char error[128] = "Invalid replay command";
  bool ok = false;
  if (!strcmp(f[0], "replay_status") && n == 1) ok = true;
  else if (!strcmp(f[0], "replay_upload_begin") && n == 3 && replay_request_id(f[1])) {
    uint32_t size;
    if (wire_number(f[2], REPLAY_FILE_MAX, &size) && size) {
      clear(); upload = calloc(size + 1, 1);
      if (upload) { strcpy(token, f[1]); length = size; ok = true; }
      else strcpy(error, "Out of memory");
    }
  } else if (!strcmp(f[0], "replay_capture_begin") && n==4 && replay_request_id(f[1])) {
    uint32_t size; uint8_t name[64];
    size_t namesize=capture_unbase64(f[3],name,63);
    if (namesize && !memchr(name,0,namesize) && wire_number(f[2],REPLAY_CAPTURE_MAX,&size) && size>=24) {
      clear(); upload=heap_caps_malloc(size+1,MALLOC_CAP_SPIRAM|MALLOC_CAP_8BIT);
      if (upload) {
        strcpy(token,f[1]); length=size; capture=true;
        memcpy(capture_name,name,namesize); capture_name[namesize]=0; ok=true;
      } else strcpy(error,"Not enough ESP32 capture memory");
    } else strcpy(error,"Choose an HCI capture up to 4 MiB");
  } else if (!strcmp(f[0], "replay_upload_chunk") && n == 4 && upload && !strcmp(token, f[1])) {
    uint32_t offset;
    uint8_t bytes[384];
    size_t size = capture_unbase64(f[3], bytes, sizeof(bytes));
    if (size && wire_number(f[2], length, &offset) && offset <= used && size <= length - offset) {
      if (offset == used) { memcpy(upload + used, bytes, size); used += size; ok = true; }
      else if (offset + size <= used && !memcmp(upload + offset, bytes, size)) ok = true;
    }
  } else if (!strcmp(f[0],"replay_capture_commit") && n==2 && capture && upload && !strcmp(token,f[1])) {
    int count=used==length?replay_capture_list((uint8_t *)upload,length,connections,error):-1;
    if (used!=length) strcpy(error,"Capture upload is incomplete");
    if (count>0) {
      connection_count=count;
      char event[128];
      snprintf(event,sizeof(event),"replay_capture_count\t%s\t%u",token,connection_count);
      ok=uart_emit_wait(WireEvent,0,event,250);
      for (unsigned i=0;i<connection_count && ok;i++) {
        snprintf(event,sizeof(event),"replay_capture_connection\t%s\t%u\t%s\t%lu",token,i,
                 connections[i].mac,(unsigned long)connections[i].frame);
        ok=uart_emit_wait(WireEvent,0,event,250);
      }
      if (!ok) strcpy(error,"Connection list interrupted; reopen capture");
    }
  } else if (!strcmp(f[0],"replay_capture_select") && n==3 && capture && upload && connection_count && !strcmp(token,f[1])) {
    uint32_t index;
    if (wire_number(f[2],connection_count-1,&index)) {
      profile=replay_capture_profile((uint8_t *)upload,length,&connections[index],capture_name,error);
      if (profile) { free(upload); upload=NULL; capture=false; ok=true; }
    }
  } else if (!strcmp(f[0],"replay_upload_abort") && n==2 && !strcmp(token,f[1])) {
    clear(); ok=true;
  } else if (!strcmp(f[0], "replay_upload_commit") && n == 2 && !capture && !strcmp(token, f[1])) {
    if (profile) ok = true;
    else if (upload && used == length && replay_json_safe(upload, length)) {
      cJSON *j = cJSON_ParseWithOpts(upload, NULL, true);
      ReplayProfile *validated = replay_profile_parse(j, error);
      if (validated) { free(validated); profile = j; free(upload); upload = NULL; ok = true; }
      else cJSON_Delete(j);
    } else strcpy(error, "Upload is incomplete or malformed");
  } else if (!strcmp(f[0], "replay_run") && n == 4) {
    if (profile && !strcmp(token, f[3])) ok = replay_run("flipper", f[1], f[2], profile, error);
    else strcpy(error,"Replay file expired; reload capture");
  }
  else if (!strcmp(f[0], "replay_cancel") && n == 2) ok = replay_cancel("flipper", f[1], error);
  else if (!strcmp(f[0], "replay_disconnect") && n == 1) ok = replay_disconnect("flipper", NULL, error);
  /* Status polling and rejected commands must not keep an abandoned file alive. */
  if (ok && upload && (!strcmp(f[0], "replay_upload_begin") ||
      !strcmp(f[0], "replay_capture_begin") || !strcmp(f[0], "replay_upload_chunk") ||
      !strcmp(f[0], "replay_capture_commit"))) touched = xTaskGetTickCount();
  char reply[160];
  snprintf(reply, sizeof(reply), "%s\t%s", ok ? "ok" : "error", ok ? "replay" : error);
  uart_emit_wait(WireReply, id, reply, 250);
  report();
  return true;
}
