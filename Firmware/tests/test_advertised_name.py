"""Exercise the scan name parser with separate advertising and response payloads."""
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT=Path(__file__).resolve().parents[1]

@unittest.skipUnless(shutil.which('cc'),'requires host C compiler')
class AdvertisedNameTest(unittest.TestCase):
    def test_names(self):
        source=r'''
#include "advertised_name.h"
#include <assert.h>
#include <string.h>
int main(void) {
  char name[32];
  unsigned char packet[62]={2,1,6};
  /* Padding must not hide the independent scan-response fields. */
  const unsigned char response[]={12,9,'S','A','U','N','A','B','O','X',' ','G','O'};
  memcpy(packet+31,response,sizeof(response));
  assert(ble_advertised_name(packet,31,sizeof(response),name,sizeof(name))==9);
  assert(!strcmp(name,"SAUNABOX GO"));
  unsigned char short_name[]={3,8,'G','O'};
  memcpy(packet,short_name,sizeof(short_name));
  assert(ble_advertised_name(packet,31,sizeof(response),name,sizeof(name))==9);
  assert(!strcmp(name,"SAUNABOX GO"));
  assert(ble_advertised_name(short_name,sizeof(short_name),0,name,sizeof(name))==8);
  assert(!strcmp(name,"GO"));
  unsigned char complete[]={5,9,'F','u','l','l',3,8,'S','h'};
  assert(ble_advertised_name(complete,sizeof(complete),0,name,sizeof(name))==9);
  assert(!strcmp(name,"Full"));
  unsigned char bad[]={31,9,'x'};
  assert(!ble_advertised_name(bad,sizeof(bad),0,name,sizeof(name)) && !name[0]);
  unsigned char control[]={4,9,'A','\t','B'};
  assert(ble_advertised_name(control,sizeof(control),0,name,sizeof(name))==9);
  assert(!strcmp(name,"A B"));
  assert(!ble_advertised_name(packet,32,0,name,sizeof(name)));
  assert(!ble_advertised_name(packet,0,32,name,sizeof(name)));
  return 0;
}
'''
        with tempfile.TemporaryDirectory() as folder:
            folder=Path(folder); test=folder/'test.c'; test.write_text(source)
            core=ROOT/'main/ble'
            subprocess.run(['cc','-std=c17','-Wall','-Wextra','-Werror','-fsanitize=address,undefined',
                            f'-I{core}',str(test),str(core/'advertised_name.c'),'-o',str(folder/'test')],check=True)
            subprocess.run([str(folder/'test')],check=True)

if __name__=='__main__': unittest.main()
