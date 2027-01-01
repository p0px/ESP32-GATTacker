#include "replay_host.h"
#include <stdio.h>
#include <errno.h>
#include "replay.c"

struct Sync { pthread_mutex_t mutex; pthread_cond_t cond; unsigned count; };
struct Queue { pthread_mutex_t mutex; unsigned count, head, capacity; size_t size; unsigned char *data; };
static void pause_ms(unsigned ms) { struct timespec t={ms/1000,(ms%1000)*1000000}; nanosleep(&t,NULL); }
SemaphoreHandle_t xSemaphoreCreateBinary(void) {
  struct Sync *s=calloc(1,sizeof(*s)); pthread_mutex_init(&s->mutex,NULL); pthread_cond_init(&s->cond,NULL); return s;
}
SemaphoreHandle_t xSemaphoreCreateMutex(void) { struct Sync *s=xSemaphoreCreateBinary(); s->count=1; return s; }
int xSemaphoreTake(SemaphoreHandle_t s,uint32_t ms) {
  pthread_mutex_lock(&s->mutex);
  struct timespec until; clock_gettime(CLOCK_REALTIME,&until);
  until.tv_sec+=ms/1000; until.tv_nsec+=(ms%1000)*1000000L;
  if (until.tv_nsec>=1000000000L) {until.tv_sec++;until.tv_nsec-=1000000000L;}
  while (!s->count) {
    if (!ms) {pthread_mutex_unlock(&s->mutex);return 0;}
    int r=ms==UINT32_MAX?pthread_cond_wait(&s->cond,&s->mutex):pthread_cond_timedwait(&s->cond,&s->mutex,&until);
    if (r==ETIMEDOUT) {pthread_mutex_unlock(&s->mutex);return 0;}
  }
  s->count--; pthread_mutex_unlock(&s->mutex); return 1;
}
void xSemaphoreGive(SemaphoreHandle_t s) {pthread_mutex_lock(&s->mutex);s->count=1;pthread_cond_signal(&s->cond);pthread_mutex_unlock(&s->mutex);}
QueueHandle_t xQueueCreate(unsigned n,size_t size) {
  struct Queue *q=calloc(1,sizeof(*q));pthread_mutex_init(&q->mutex,NULL);q->capacity=n;q->size=size;q->data=calloc(n,size);return q;
}
int xQueueSend(QueueHandle_t q,const void *p,uint32_t ms) {
  (void)ms;pthread_mutex_lock(&q->mutex);bool ok=q->count<q->capacity;
  if(ok){memcpy(q->data+((q->head+q->count)%q->capacity)*q->size,p,q->size);q->count++;}
  pthread_mutex_unlock(&q->mutex);return ok;
}
int xQueueReceive(QueueHandle_t q,void *p,uint32_t ms) {
  for(unsigned wait=0;;wait++) {
    pthread_mutex_lock(&q->mutex);bool ok=q->count;
    if(ok){memcpy(p,q->data+q->head*q->size,q->size);q->head=(q->head+1)%q->capacity;q->count--;}
    pthread_mutex_unlock(&q->mutex);if(ok)return 1;if(wait>=ms)return 0;pause_ms(1);
  }
}
void xQueueReset(QueueHandle_t q){pthread_mutex_lock(&q->mutex);q->count=q->head=0;pthread_mutex_unlock(&q->mutex);}
static SemaphoreHandle_t wake;
static void *thread_entry(void *arg){(void)arg;task(NULL);return NULL;}
int xTaskCreate(void(*fn)(void*),const char*n,unsigned stack,void*arg,unsigned priority,TaskHandle_t*t){
  (void)fn;(void)n;(void)stack;(void)arg;(void)priority;wake=xSemaphoreCreateBinary();return pthread_create(t,NULL,thread_entry,NULL)==0;
}
void xTaskNotifyGive(TaskHandle_t t){(void)t;xSemaphoreGive(wake);}
void ulTaskNotifyTake(int clear,uint32_t ms){(void)clear;xSemaphoreTake(wake,ms);}
int64_t esp_timer_get_time(void){struct timespec t;clock_gettime(CLOCK_MONOTONIC,&t);return (int64_t)t.tv_sec*1000000+t.tv_nsec/1000;}
uint32_t esp_random(void){return 123;}
int esp_read_mac(uint8_t *m,int t){(void)t;memset(m,0x11,6);return 0;}
int esp_iface_mac_addr_set(uint8_t*m,int t){(void)t;assert(m[0]==0x11);return 0;}
static atomic_bool claimed, proxy;
bool gatt_replay_claim(void){if(proxy)return false;bool expected=false;return atomic_compare_exchange_strong(&claimed,&expected,true);}
void gatt_replay_release(void){claimed=false;}
bool gatt_replay_owned(void){return claimed;}
bool gatt_parse_mac(const char*s,uint8_t*m){
  unsigned v[6];if(!s||strlen(s)!=17||sscanf(s,"%2x:%2x:%2x:%2x:%2x:%2x",v,v+1,v+2,v+3,v+4,v+5)!=6)return false;
  if(m)for(unsigned i=0;i<6;i++)m[i]=v[i];return true;
}
ble_device_t devices[50]={{{2,0,0,0,0,1},1},{{2,0,0,0,0,2},0}};
int device_count=2;
static atomic_uint opens,writes,subscriptions,closes;
static atomic_bool missing, reject_write, drop_reply, indicate;
static unsigned reply_probe, probe_writes;
static bool initial_update_sent;
static Callback cb;
bool ble_stack_init(void){assert(claimed&&!proxy);return true;}
void ble_stack_deinit(bool release){(void)release;assert(claimed&&!proxy);closes++;}
int esp_ble_gattc_close(int i,uint16_t c){(void)i;(void)c;return 0;}
static void event(esp_gattc_cb_event_t k,esp_ble_gattc_cb_param_t p){cb(k,1,&p);}
int esp_ble_gattc_register_callback(Callback f){cb=f;return 0;}
int esp_ble_gattc_app_register(int app){assert(app==1);event(ESP_GATTC_REG_EVT,(esp_ble_gattc_cb_param_t){.reg={0}});return 0;}
int esp_ble_gatt_set_local_mtu(int m){assert(m==247);return 0;}
int esp_ble_gattc_open(int i,uint8_t*m,int type,bool direct){(void)i;assert(direct);assert(type==(m[5]==1?1:0));opens++;initial_update_sent=false;event(ESP_GATTC_OPEN_EVT,(esp_ble_gattc_cb_param_t){.open={0,7,23}});return 0;}
int esp_ble_gattc_send_mtu_req(int i,uint16_t c){(void)i;(void)c;event(ESP_GATTC_CFG_MTU_EVT,(esp_ble_gattc_cb_param_t){.cfg_mtu={0,7,247}});return 0;}
int esp_ble_gattc_search_service(int i,uint16_t c,void*p){(void)i;(void)c;(void)p;event(ESP_GATTC_SEARCH_CMPL_EVT,(esp_ble_gattc_cb_param_t){.search_cmpl={0}});return 0;}
int esp_ble_gattc_get_service(int i,uint16_t c,esp_bt_uuid_t*u,esp_gattc_service_elem_t*r,uint16_t*n,int off){(void)i;(void)c;(void)off;assert(u->uuid.uuid16==0x180f);*n=1;r[0]=(esp_gattc_service_elem_t){1,20};return 0;}
int esp_ble_gattc_get_char_by_uuid(int i,uint16_t c,uint16_t start,uint16_t end,esp_bt_uuid_t u,esp_gattc_char_elem_t*r,uint16_t*n){(void)i;(void)c;(void)start;(void)end;*n=missing?0:1;r[0]=(esp_gattc_char_elem_t){u.uuid.uuid16==0x2a1a?12:10,0xff};return 0;}
int esp_ble_gattc_get_descr_by_char_handle(int i,uint16_t c,uint16_t h,esp_bt_uuid_t u,esp_gattc_descr_elem_t*r,uint16_t*n){(void)i;(void)c;assert((h==10||h==12)&&u.uuid.uuid16==0x2902);*n=1;r[0].handle=h==12?13:11;return 0;}
int esp_ble_gattc_register_for_notify(int i,uint8_t*m,uint16_t h){(void)i;(void)m;subscriptions++;event(ESP_GATTC_REG_FOR_NOTIFY_EVT,(esp_ble_gattc_cb_param_t){.reg_for_notify={0,h}});return 0;}
int esp_ble_gattc_write_char_descr(int i,uint16_t c,uint16_t h,uint16_t n,uint8_t*v,int type,int auth){
  (void)i;(void)c;(void)auth;assert((h==11||h==13)&&n==2&&v[0]==1&&type==1);
  if(reply_probe==2 && !initial_update_sent) {
    initial_update_sent=true; uint8_t reply[]={0x42};
    event(ESP_GATTC_NOTIFY_EVT,(esp_ble_gattc_cb_param_t){.notify={10,1,reply,true}});
  }
  event(ESP_GATTC_WRITE_DESCR_EVT,(esp_ble_gattc_cb_param_t){.write={0,h}});return 0;
}
int esp_ble_gattc_write_char(int i,uint16_t c,uint16_t h,uint16_t n,uint8_t*v,int type,int auth){
  (void)i;(void)c;(void)auth;assert(n==1&&v[0]==1&&h==10);writes++;
  if(reply_probe==3 || reply_probe==4) {
    assert(type==ESP_GATT_WRITE_TYPE_NO_RSP);
    probe_writes++;
    bool respond=reply_probe==3 || probe_writes==1;
    uint8_t reply[]={0x42};
    if(respond && probe_writes==1)
      event(ESP_GATTC_NOTIFY_EVT,(esp_ble_gattc_cb_param_t){.notify={12,1,reply,true}});
    event(ESP_GATTC_WRITE_CHAR_EVT,(esp_ble_gattc_cb_param_t){.write={0,h}});
    if(respond && probe_writes==2)
      event(ESP_GATTC_NOTIFY_EVT,(esp_ble_gattc_cb_param_t){.notify={12,1,reply,true}});
    return 0;
  }
  probe_writes++;
  unsigned updates=reply_probe==1?(probe_writes==1?2:0):1;
  if(!drop_reply) for(unsigned k=0;k<updates;k++) {uint8_t reply[]={0x42};event(ESP_GATTC_NOTIFY_EVT,(esp_ble_gattc_cb_param_t){.notify={h,1,reply,!indicate}});}
  event(ESP_GATTC_WRITE_CHAR_EVT,(esp_ble_gattc_cb_param_t){.write={reject_write?0x8f:0,h}});return 0;
}
int esp_ble_gattc_read_char(int i,uint16_t c,uint16_t h,int auth){(void)i;(void)c;(void)auth;uint8_t v[]={0x42};event(ESP_GATTC_READ_CHAR_EVT,(esp_ble_gattc_cb_param_t){.read={0,h,1,v}});return 0;}
int esp_ble_gattc_read_char_descr(int i,uint16_t c,uint16_t h,int auth){return esp_ble_gattc_read_char(i,c,h,auth);}

static const char *valid="{\"version\":1,\"name\":\"Test action\",\"setup\":[{\"op\":\"subscribe\",\"service\":\"180f\",\"characteristic\":\"2a19\",\"mode\":\"notify\"}],\"steps\":[{\"op\":\"write\",\"service\":\"180f\",\"characteristic\":\"2a19\",\"mode\":\"request\",\"value\":\"01\"},{\"op\":\"expect\",\"service\":\"180f\",\"characteristic\":\"2a19\",\"mode\":\"notify\",\"value\":\"42\",\"ms\":30}]}";
static void await_state(const char *expected) {
  for(unsigned i=0;i<1000;i++) {
    cJSON *j=replay_status();const char *s=cJSON_GetObjectItem(j,"state")->valuestring;
    bool ok=!strcmp(s,expected);
    if(!ok&&!strcmp(s,"failed")&&strcmp(expected,"failed")) {char *dump=cJSON_Print(j);fprintf(stderr,"Unexpected: %s\n",dump);free(dump);assert(false);}
    cJSON_Delete(j);if(ok)return;pause_ms(2);
  }
  fprintf(stderr,"Timed out waiting for %s\n",expected);assert(false);
}
static void run(const char *id,const char *mac,const char *json) {
  cJSON *j=cJSON_Parse(json);char error[128];assert(replay_run("web",id,mac,j,error));cJSON_Delete(j);
}
static void profile_tests(void) {
  char error[128];cJSON *j=cJSON_Parse(valid);ReplayProfile *p=replay_profile_parse(j,error);assert(p&&p->count==3&&p->setup_count==1);free(p);
  cJSON *write=cJSON_GetArrayItem(cJSON_GetObjectItem(j,"steps"),0);
  cJSON_AddStringToObject(write,"handle","10");assert(!replay_profile_parse(j,error));cJSON_DeleteItemFromObject(write,"handle");
  cJSON_ReplaceItemInObject(write,"mode",cJSON_CreateString("signed"));assert(!replay_profile_parse(j,error));
  cJSON_ReplaceItemInObject(write,"mode",cJSON_CreateString("request"));cJSON_AddStringToObject(write,"descriptor","2902");assert(!replay_profile_parse(j,error));cJSON_DeleteItemFromObject(write,"descriptor");
  cJSON_AddStringToObject(write,"value","02");assert(!replay_profile_parse(j,error));cJSON_Delete(j);
  assert(!replay_json_safe("{\"name\":\"a\\u0000b\"}",20));
  assert(!replay_json_safe("[[[[[[[[[0]]]]]]]]]",19));
  assert(replay_request_id("ab-12_X")&&!replay_request_id("id\tbad"));
}
int main(void) {
  profile_tests();replay_init();char error[128];
  proxy=true;cJSON *j=cJSON_Parse(valid);assert(!replay_run("web","busy","02:00:00:00:00:01",j,error));cJSON_Delete(j);assert(writes==0);proxy=false;
  run("one","02:00:00:00:00:01",valid);await_state("completed");assert(opens==1&&writes==1&&subscriptions==1);
  j=cJSON_Parse(valid);assert(!replay_run("web","one","02:00:00:00:00:01",j,error));cJSON_Delete(j);assert(writes==1);
  run("two","02:00:00:00:00:01",valid);await_state("completed");assert(opens==1&&writes==2&&subscriptions==1);
  run("three","02:00:00:00:00:02",valid);await_state("completed");assert(opens==2&&writes==3&&subscriptions==2);
  assert(replay_prepare_scan());assert(!claimed);
  missing=true;run("missing","02:00:00:00:00:01",valid);await_state("failed");assert(writes==3&&subscriptions==2);missing=false;
  reject_write=true;run("rejected","02:00:00:00:00:01",valid);await_state("failed");assert(writes==4&&!claimed);reject_write=false;
  drop_reply=true;run("timeout","02:00:00:00:00:01",valid);await_state("failed");assert(writes==5&&!claimed);drop_reply=false;
  indicate=true;run("wrong-mode","02:00:00:00:00:01",valid);await_state("failed");assert(writes==6&&!claimed);indicate=false;
  run("cancel","02:00:00:00:00:01","{\"version\":1,\"name\":\"Wait\",\"setup\":[],\"steps\":[{\"op\":\"delay\",\"ms\":2000},{\"op\":\"read\",\"service\":\"180f\",\"characteristic\":\"2a19\"}]}");
  await_state("sending");assert(!replay_prepare_scan());assert(!replay_cancel("flipper","cancel",error));assert(replay_cancel("web","cancel",error));await_state("cancelled");assert(!claimed&&writes==6);
  run("unknown","02:00:00:00:00:03",valid);await_state("failed");assert(writes==6&&!claimed);
  /* An extra update from the first write cannot acknowledge the next write. */
  reply_probe=1; probe_writes=0;
  j=cJSON_Parse(valid); cJSON *steps=cJSON_GetObjectItem(j,"steps");
  cJSON_AddItemToArray(steps,cJSON_Duplicate(cJSON_GetArrayItem(steps,0),true));
  cJSON_AddItemToArray(steps,cJSON_Duplicate(cJSON_GetArrayItem(steps,1),true));
  char *text=cJSON_PrintUnformatted(j);
  run("stale-reply","02:00:00:00:00:01",text);await_state("failed");
  assert(writes==8 && !claimed);free(text);cJSON_Delete(j);
  /* Reads before subscription put setup inside a full imported sequence. */
  reply_probe=2;
  j=cJSON_Parse(valid);steps=cJSON_GetObjectItem(j,"steps");
  cJSON *sub=cJSON_DetachItemFromArray(cJSON_GetObjectItem(j,"setup"),0);
  cJSON_InsertItemInArray(steps,0,sub);
  cJSON_InsertItemInArray(steps,1,cJSON_Duplicate(cJSON_GetArrayItem(steps,2),true));
  cJSON_InsertItemInArray(steps,0,cJSON_Parse("{\"op\":\"read\",\"service\":\"180f\",\"characteristic\":\"2a19\"}"));
  text=cJSON_PrintUnformatted(j);unsigned opened=opens;
  run("full-first","02:00:00:00:00:01",text);await_state("completed");
  run("full-repeat","02:00:00:00:00:01",text);await_state("completed");
  assert(opens==opened+2 && writes==10);free(text);cJSON_Delete(j);
  assert(replay_prepare_scan());reply_probe=0;
  /* Separate command/response characteristics and no-response writes, matching
   * the transport shape of a Tile recording without using Tile protocol data. */
  const char *separate="{\"version\":1,\"name\":\"Separated I/O\",\"setup\":[{\"op\":\"subscribe\",\"service\":\"180f\",\"characteristic\":\"2a1a\",\"mode\":\"notify\"}],\"steps\":[{\"op\":\"write\",\"service\":\"180f\",\"characteristic\":\"2a19\",\"mode\":\"command\",\"value\":\"01\"},{\"op\":\"expect\",\"service\":\"180f\",\"characteristic\":\"2a1a\",\"mode\":\"notify\",\"ms\":100},{\"op\":\"delay\",\"ms\":20},{\"op\":\"write\",\"service\":\"180f\",\"characteristic\":\"2a19\",\"mode\":\"command\",\"value\":\"01\"},{\"op\":\"expect\",\"service\":\"180f\",\"characteristic\":\"2a1a\",\"mode\":\"notify\",\"ms\":100}]}";
  reply_probe=3;probe_writes=0;opened=opens;unsigned subscribed=subscriptions;
  run("separate-two","02:00:00:00:00:01",separate);await_state("completed");
  assert(opens==opened+1 && probe_writes==2 && subscriptions==subscribed+1);
  assert(replay_prepare_scan());
  reply_probe=4;probe_writes=0;
  run("separate-missing","02:00:00:00:00:01",separate);await_state("failed");
  cJSON *failed=replay_status();
  assert(!strcmp(cJSON_GetObjectItem(failed,"error")->valuestring,"Expected device reply was not received"));
  assert(cJSON_GetObjectItem(failed,"step")->valueint==6 && probe_writes==2 && !claimed);
  cJSON_Delete(failed);reply_probe=0;
  /* Status traffic during a pause before another command need not accumulate. */
  deadline=esp_timer_get_time()+1000000; atomic_store(&overflow,false);
  for(unsigned k=0;k<20;k++) {
    Event update={.kind=ESP_GATTC_NOTIFY_EVT,.handle=10,.notify=true,.epoch=atomic_load(&reply_epoch)};
    assert(xQueueSend(events,&update,0));
  }
  ReplayStep delay={.op=ReplayDelay,.ms=2};Resolved target={0};
  assert(execute(&delay,&target,false,error) && !inbox_count);
  puts("Replay profile and worker integration checks passed");
  return 0;
}
