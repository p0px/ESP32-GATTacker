#include "ble/ble.h"
#include "advertised_name.h"

#define TAG "ble"

bool initialized = false;

#define MAX_DEVICES 50

int device_count = 0;
ble_device_t devices[50];
SemaphoreHandle_t scan_complete_semaphore;
static int requested_scan_seconds;

// Function to add a device to the array
static void add_device(esp_bd_addr_t bd_addr, const char *name, unsigned name_type, int rssi, esp_ble_addr_type_t type) {
  // Check if the device is already in the list
  for (int i = 0; i < device_count; i++) {
    if (memcmp(devices[i].bd_addr, bd_addr, sizeof(esp_bd_addr_t)) == 0) {
      if (*name && name_type>=devices[i].name_type) {
        snprintf(devices[i].name, sizeof(devices[i].name), "%s", name);
        devices[i].name_type=name_type;
      }
      devices[i].rssi = rssi;
      devices[i].address_type = type;
      return;
    }
  }

  // Add the new device if the array is not full
  if (device_count < MAX_DEVICES) {
    memcpy(devices[device_count].bd_addr, bd_addr, sizeof(esp_bd_addr_t));
    strncpy(devices[device_count].name, name, ESP_BLE_ADV_DATA_LEN_MAX);
    devices[device_count].name[ESP_BLE_ADV_DATA_LEN_MAX] = '\0';
    devices[device_count].name_type=name_type;
    devices[device_count].rssi = rssi;
    devices[device_count].address_type = type;
    device_count++;
  }
}

// https://github.com/espressif/arduino-esp32/blob/master/libraries/BLE/src/BLEDevice.cpp#L353
static void bluedroid_init() {
  esp_err_t errRc = ESP_OK;
  esp_bluedroid_status_t bt_state = esp_bluedroid_get_status();
  if (bt_state == ESP_BLUEDROID_STATUS_UNINITIALIZED) {
    errRc = esp_bluedroid_init();
    if (errRc != ESP_OK) {
      ESP_LOGE(TAG, "esp_bluedroid_init: rc=%d %s", errRc, esp_err_to_name(errRc));
      return;
    }
  }

  if (bt_state != ESP_BLUEDROID_STATUS_ENABLED) {
    errRc = esp_bluedroid_enable();
    if (errRc != ESP_OK) {
      ESP_LOGE(TAG, "esp_bluedroid_enable: rc=%d %s", errRc, esp_err_to_name(errRc));
      return;
    }
  }

  errRc = esp_ble_gap_set_device_name("");
  if (errRc != ESP_OK) {
    ESP_LOGE(TAG, "esp_ble_gap_set_device_name: rc=%d %s", errRc, esp_err_to_name(errRc));
    return;
  };

  // Let Bluedroid finish enabling before registration or scan setup.
  vTaskDelay(pdMS_TO_TICKS(200));
  initialized = true;
}

bool ble_stack_init() {
  if (initialized) {
    return true;
  }

  esp_bt_mode_t esp_bt_mode = ESP_BT_MODE_BLE;
  esp_bt_controller_config_t cfg = BT_CONTROLLER_INIT_CONFIG_DEFAULT();
  
  if (esp_bt_controller_get_status() == ESP_BT_CONTROLLER_STATUS_ENABLED) {
    bluedroid_init();
    return initialized;
  }
  esp_err_t ret;
  if (esp_bt_controller_get_status() == ESP_BT_CONTROLLER_STATUS_IDLE) {
    if ((ret = esp_bt_controller_init(&cfg)) != ESP_OK) {
      ESP_LOGE(TAG, "initialize controller failed: %s", esp_err_to_name(ret));
      return false;
    }
  }
  if (esp_bt_controller_get_status() == ESP_BT_CONTROLLER_STATUS_INITED) {
    if ((ret = esp_bt_controller_enable(esp_bt_mode)) != ESP_OK) {
      ESP_LOGE(TAG, "BT Enable mode=%d failed %s", esp_bt_mode, esp_err_to_name(ret));
      return false;
    }
  }
  if (esp_bt_controller_get_status() == ESP_BT_CONTROLLER_STATUS_ENABLED) {
    bluedroid_init();
    return initialized;
  }
  ESP_LOGE(TAG, "BT Start failed");
  return false;
}

void ble_stack_deinit(bool release_memory) {
  if (!initialized) {
    return;
  }

  esp_bluedroid_disable();
  esp_bluedroid_deinit();
  esp_bt_controller_disable();
  esp_bt_controller_deinit();

  if (release_memory) {
    esp_bt_controller_mem_release(ESP_BT_MODE_BTDM);
  } else {
    initialized = false;
  }
}

// GAP callback used for populating devices from BLE advertisements
static void esp_gap_cb(esp_gap_ble_cb_event_t event, esp_ble_gap_cb_param_t *param) {
  switch (event) {
    case ESP_GAP_BLE_SCAN_PARAM_SET_COMPLETE_EVT:
      if (param->scan_param_cmpl.status != ESP_BT_STATUS_SUCCESS ||
          esp_ble_gap_start_scanning(requested_scan_seconds) != ESP_OK) {
        xSemaphoreGive(scan_complete_semaphore);
      }
      break;
    case ESP_GAP_BLE_SCAN_RESULT_EVT: {
      switch (param->scan_rst.search_evt) {
        case ESP_GAP_SEARCH_INQ_RES_EVT: {
          char name[ESP_BLE_ADV_DATA_LEN_MAX + 1] = "";
          unsigned name_type=ble_advertised_name(param->scan_rst.ble_adv,
              param->scan_rst.adv_data_len,param->scan_rst.scan_rsp_len,name,sizeof(name));

          if (param->scan_rst.ble_evt_type == ESP_BLE_EVT_CONN_ADV ||
              param->scan_rst.ble_evt_type == ESP_BLE_EVT_CONN_DIR_ADV) {
            add_device(param->scan_rst.bda, name, name_type, param->scan_rst.rssi, param->scan_rst.ble_addr_type);
          } else if (param->scan_rst.ble_evt_type == ESP_BLE_EVT_SCAN_RSP) {
            for (int i = 0; i < device_count; i++)
              if (!memcmp(devices[i].bd_addr, param->scan_rst.bda, 6)) {
                add_device(param->scan_rst.bda, name, name_type, param->scan_rst.rssi, param->scan_rst.ble_addr_type);
                break;
              }
          }
          break;
        }
        case ESP_GAP_SEARCH_INQ_CMPL_EVT: {
          xSemaphoreGive(scan_complete_semaphore);
          break;
        }
        default:
          break;
      }
      break;
    }

    default:
      break;
  }
}

// Function to initiate BLE scanning for a specified duration (in seconds) with a void callback
void start_ble_scan(int scan_duration_seconds, void (*callback)()) {
  // Keep the semaphore alive for any late completion callback.
  if (!scan_complete_semaphore) scan_complete_semaphore = xSemaphoreCreateBinary();
  if (!scan_complete_semaphore) return;
  while (xSemaphoreTake(scan_complete_semaphore, 0) == pdTRUE) {}
  requested_scan_seconds = scan_duration_seconds;
  device_count = 0;

  esp_ble_gap_register_callback(esp_gap_cb);
  esp_ble_gap_set_scan_params(&default_scan_params);

  ESP_LOGI(TAG, "Starting BLE scan for %d seconds", scan_duration_seconds);


  // Wait for the semaphore to be given when scanning is complete
  if (xSemaphoreTake(scan_complete_semaphore,
                     pdMS_TO_TICKS((scan_duration_seconds + 2) * 1000)) == pdTRUE) {
    if (callback != NULL) {
      callback();
    } else {
      for (int i = 0; i < device_count; i++) {
        ESP_LOGI(TAG, "Device %d - BDADDR: %02x:%02x:%02x:%02x:%02x:%02x, Name: %s, RSSI: %d",
                 i,
                 devices[i].bd_addr[0], devices[i].bd_addr[1],
                 devices[i].bd_addr[2], devices[i].bd_addr[3],
                 devices[i].bd_addr[4], devices[i].bd_addr[5],
                 devices[i].name, devices[i].rssi);
      }
    }
  }

  esp_ble_gap_stop_scanning();
}
