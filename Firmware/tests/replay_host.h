/* Minimal host platform for exercising the production replay worker. No BLE radio. */
#pragma once
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <pthread.h>
#include <time.h>
#include <stdatomic.h>
#include "replay_profile.h"
typedef int esp_err_t;
typedef void *httpd_handle_t;
#define ESP_OK 0
#define ESP_ERR_NO_MEM 1
#define ESP_ERROR_CHECK(x) assert((x)==ESP_OK)
#define ESP_MAC_BT 0
#define ESP_GATT_OK 0
#define ESP_GATT_IF_NONE -1
#define ESP_GATT_AUTH_REQ_NONE 0
#define ESP_GATT_WRITE_TYPE_RSP 1
#define ESP_GATT_WRITE_TYPE_NO_RSP 2
#define ESP_UUID_LEN_16 2
#define ESP_UUID_LEN_32 4
#define ESP_UUID_LEN_128 16
#define ESP_GATT_CHAR_PROP_BIT_READ 2
#define ESP_GATT_CHAR_PROP_BIT_WRITE_NR 4
#define ESP_GATT_CHAR_PROP_BIT_WRITE 8
#define ESP_GATT_CHAR_PROP_BIT_NOTIFY 16
#define ESP_GATT_CHAR_PROP_BIT_INDICATE 32
typedef int esp_gatt_if_t, esp_gatt_status_t, esp_ble_addr_type_t, esp_gatt_write_type_t;
#define BLE_ADDR_TYPE_PUBLIC 0
typedef struct { unsigned len; union { uint16_t uuid16; uint32_t uuid32; uint8_t uuid128[16]; } uuid; } esp_bt_uuid_t;
typedef struct { uint16_t start_handle, end_handle; } esp_gattc_service_elem_t;
typedef struct { uint16_t char_handle, properties; } esp_gattc_char_elem_t;
typedef struct { uint16_t handle; } esp_gattc_descr_elem_t;
typedef struct { uint8_t bd_addr[6]; esp_ble_addr_type_t address_type; } ble_device_t;
extern ble_device_t devices[50];
extern int device_count;
typedef enum { ESP_GATTC_REG_EVT, ESP_GATTC_OPEN_EVT, ESP_GATTC_CFG_MTU_EVT,
  ESP_GATTC_SEARCH_CMPL_EVT, ESP_GATTC_REG_FOR_NOTIFY_EVT, ESP_GATTC_WRITE_CHAR_EVT,
  ESP_GATTC_WRITE_DESCR_EVT, ESP_GATTC_READ_CHAR_EVT, ESP_GATTC_READ_DESCR_EVT,
  ESP_GATTC_NOTIFY_EVT, ESP_GATTC_DISCONNECT_EVT, ESP_GATTC_SRVC_CHG_EVT } esp_gattc_cb_event_t;
typedef union {
  struct { int status; } reg, search_cmpl;
  struct { int status; uint16_t conn_id, mtu; } open, cfg_mtu;
  struct { int status; uint16_t handle; } reg_for_notify, write;
  struct { int status; uint16_t handle, value_len; uint8_t *value; } read;
  struct { uint16_t handle, value_len; uint8_t *value; bool is_notify; } notify;
} esp_ble_gattc_cb_param_t;
typedef void (*Callback)(esp_gattc_cb_event_t,esp_gatt_if_t,esp_ble_gattc_cb_param_t*);
typedef struct Sync *SemaphoreHandle_t;
typedef struct Queue *QueueHandle_t;
typedef pthread_t TaskHandle_t;
typedef uint32_t TickType_t;
#define pdTRUE 1
#define pdPASS 1
#define portMAX_DELAY UINT32_MAX
#define pdMS_TO_TICKS(x) (x)
SemaphoreHandle_t xSemaphoreCreateMutex(void);
SemaphoreHandle_t xSemaphoreCreateBinary(void);
int xSemaphoreTake(SemaphoreHandle_t,uint32_t);
void xSemaphoreGive(SemaphoreHandle_t);
QueueHandle_t xQueueCreate(unsigned,size_t);
int xQueueSend(QueueHandle_t,const void*,uint32_t);
int xQueueReceive(QueueHandle_t,void*,uint32_t);
void xQueueReset(QueueHandle_t);
int xTaskCreate(void(*)(void*),const char*,unsigned,void*,unsigned,TaskHandle_t*);
void xTaskNotifyGive(TaskHandle_t);
void ulTaskNotifyTake(int,uint32_t);
int64_t esp_timer_get_time(void);
uint32_t esp_random(void);
int esp_read_mac(uint8_t*,int);
int esp_iface_mac_addr_set(uint8_t*,int);
bool gatt_replay_claim(void);
void gatt_replay_release(void);
bool gatt_replay_owned(void);
bool gatt_parse_mac(const char*,uint8_t*);
bool ble_stack_init(void);
void ble_stack_deinit(bool);
int esp_ble_gattc_close(int,uint16_t);
int esp_ble_gattc_register_callback(Callback);
int esp_ble_gattc_app_register(int);
int esp_ble_gatt_set_local_mtu(int);
int esp_ble_gattc_open(int,uint8_t*,int,bool);
int esp_ble_gattc_send_mtu_req(int,uint16_t);
int esp_ble_gattc_search_service(int,uint16_t,void*);
int esp_ble_gattc_get_service(int,uint16_t,esp_bt_uuid_t*,esp_gattc_service_elem_t*,uint16_t*,int);
int esp_ble_gattc_get_char_by_uuid(int,uint16_t,uint16_t,uint16_t,esp_bt_uuid_t,esp_gattc_char_elem_t*,uint16_t*);
int esp_ble_gattc_get_descr_by_char_handle(int,uint16_t,uint16_t,esp_bt_uuid_t,esp_gattc_descr_elem_t*,uint16_t*);
int esp_ble_gattc_register_for_notify(int,uint8_t*,uint16_t);
int esp_ble_gattc_write_char_descr(int,uint16_t,uint16_t,uint16_t,uint8_t*,int,int);
int esp_ble_gattc_write_char(int,uint16_t,uint16_t,uint16_t,uint8_t*,int,int);
int esp_ble_gattc_read_char_descr(int,uint16_t,uint16_t,int);
int esp_ble_gattc_read_char(int,uint16_t,uint16_t,int);
