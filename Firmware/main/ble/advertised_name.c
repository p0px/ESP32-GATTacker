#include "advertised_name.h"

static unsigned find_name(const uint8_t *p, size_t size, char *out, size_t capacity, unsigned best) {
  for (size_t at=0;at<size;) {
    unsigned length=p[at];
    if (!length || length>size-at-1) break;
    unsigned type=p[at+1];
    if ((type==8 || type==9) && type>=best && length>1) {
      size_t n=length-1; if (n>=capacity) n=capacity-1;
      for (size_t i=0;i<n;i++) {
        uint8_t c=p[at+2+i]; out[i]=c<32 || c==127?' ':c;
      }
      out[n]=0; best=type;
    }
    at+=length+1;
  }
  return best;
}
unsigned ble_advertised_name(const uint8_t *data, size_t advertising, size_t response,
                            char *name, size_t capacity) {
  if (!name || !capacity) return 0;
  name[0]=0;
  if (!data || advertising>31 || response>31) return 0;
  unsigned kind=find_name(data,advertising,name,capacity,0);
  return find_name(data+advertising,response,name,capacity,kind);
}
