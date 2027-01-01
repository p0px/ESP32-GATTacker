"""Offline conversion tests use the production C parser under ASan/UBSan."""
import json
import os
from pathlib import Path
import random
import shutil
import struct
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
IDF = Path(os.environ.get('IDF_PATH', '/opt/esp/idf'))
u16 = lambda n: struct.pack('<H', n)
u32 = lambda n: struct.pack('<I', n)

def block(kind, data):
    length = u32(12 + len(data))
    return u32(kind) + length + data + length

def pcapng(packets, dropped=0):
    result = block(0x0a0d0d0a, u32(0x1a2b3c4d)+u16(1)+u16(0)+b'\xff'*8)
    result += block(1, u16(201)+u16(0)+u32(1033))
    for i, (direction, packet) in enumerate(packets):
        packet = struct.pack('>I', direction)+packet
        result += block(6, u32(0)+u32(0)+u32(i*4000)+u32(len(packet))*2+
                        packet+b'\x00'*(-len(packet)%4))
    return result+block(5,b'\x00'*12+u16(5)+u16(8)+u32(dropped)+u32(0))

def classic(packets, endian='<', nano=False):
    result=struct.pack(endian+'IHHIIII',0xa1b23c4d if nano else 0xa1b2c3d4,2,4,0,0,1033,201)
    for i,(direction,packet) in enumerate(packets):
        packet=struct.pack('>I',direction)+packet
        result+=struct.pack(endian+'IIII',0,i*(4000000 if nano else 4000),len(packet),len(packet))+packet
    return result

def connect(role=0, handle=1):
    return 1, bytes([4,62,19,1,0])+u16(handle)+bytes([role,0,6,5,4,3,2,1])+b'\x00'*7

def acl(direction, data, flag=2, handle=1):
    return direction, b'\x02'+u16(handle | flag<<12)+u16(len(data))+data

def att(direction, *data):
    return acl(direction,u16(len(data))+b'\x04\x00'+bytes(data))

tx=lambda *data: att(0,*data)
rx=lambda *data: att(1,*data)
disconnect=(1,bytes([4,5,4,0,1,0,19]))
discovery=[rx(2,23,0),tx(3,23,0),tx(16,1,0,255,255,0,40),rx(17,6,1,0,9,0,240,255),
           tx(8,1,0,9,0,3,40),rx(9,7,2,0,62,3,0,241,255),
           tx(4,4,0,9,0),rx(5,1,4,0,2,41)]
subscribe=[tx(18,4,0,3,0),rx(19)]

def example():
    return [connect(),*discovery,*subscribe,tx(10,3,0),rx(11,99),tx(18,3,0,1),
            rx(27,3,0,55),rx(19),tx(82,3,0,2),tx(82,3,0,2),rx(29,3,0,66),tx(30),disconnect]

@unittest.skipUnless(shutil.which('cc') and (IDF/'components/json/cJSON/cJSON.c').exists(),
                     'requires host C compiler and IDF cJSON')
class CaptureReplayTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp=tempfile.TemporaryDirectory(); cls.folder=Path(cls.temp.name)
        cls.binary=cls.folder/'capture-parser'
        core=ROOT/'main/replay'; cjson=IDF/'components/json/cJSON'
        subprocess.run(['cc','-std=c17','-Wall','-Wextra','-Werror','-fsanitize=address,undefined','-g',
                        f'-I{core}',f'-I{cjson}',str(ROOT/'tests/replay_capture_cli.c'),
                        str(core/'replay_capture.c'),str(core/'replay_profile.c'),str(cjson/'cJSON.c'),
                        '-lm','-o',str(cls.binary)],check=True)

    @classmethod
    def tearDownClass(cls): cls.temp.cleanup()

    def run_capture(self,data,index=0,ok=True):
        file=self.folder/'input.pcap'; file.write_bytes(data)
        result=subprocess.run([str(self.binary),str(file),str(index)],capture_output=True,text=True,timeout=10)
        self.assertEqual(result.returncode,0 if ok else 2,result.stderr)
        return json.loads(result.stdout) if ok else result.stderr

    def test_complete_sequence_and_classic_endianness(self):
        action=self.run_capture(pcapng(example()))
        self.assertEqual(action['setup'][0]['mode'],'both')
        self.assertEqual([s['op'] for s in action['steps']],['read','write','expect','write','write','expect'])
        self.assertEqual([s['value'] for s in action['steps'] if s['op']=='write'],['01','02','02'])
        for endian in ['<','>']:
            for nano in [False,True]: self.assertEqual(self.run_capture(classic(example(),endian,nano)),action)

    def test_connections_fragments_and_phone_exclusion(self):
        fragmented=[connect(),*discovery,acl(0,bytes([3,0,4,0,10])),acl(0,bytes([3,0]),1),rx(11,15),disconnect]
        packets=[connect(1),*discovery,disconnect,*fragmented,*example()]
        self.assertEqual(self.run_capture(pcapng(packets),0)['steps'][0]['op'],'read')
        self.assertEqual(len(self.run_capture(pcapng(packets),1)['steps']),6)

    def test_missing_setup_replies_and_unsupported(self):
        cases=[([tx(10,3,0)],'Connection start'),
               ([connect(),tx(10,3,0),rx(11,0)],'Discovery'),
               ([connect(),*discovery,tx(10,3,0)],'required reply'),
               ([connect(),*discovery,tx(10,3,0),rx(11,0),rx(27,3,0,3)],'subscription'),
               ([connect(),tx(22,3,0,0,0,1)],'Unsupported'),
               ([connect(),acl(0,b'\x01',1)],'fragment'),
               ([connect(),(1,bytes([4,8,4,0,1,0,1]))],'Encrypted')]
        for packets,message in cases:
            with self.subTest(message=message): self.assertIn(message,self.run_capture(pcapng(packets),ok=False))

    def test_loss_corruption_and_truncation(self):
        self.assertIn('dropped',self.run_capture(pcapng(example(),2),ok=False))
        data=pcapng(example())
        for length in [0,1,23,27,len(data)-1,len(data)-3]: self.run_capture(data[:length],ok=False)
        broken=bytearray(data); broken[-1]^=1; self.run_capture(broken,ok=False)
        rng=random.Random(7)
        for _ in range(50):
            broken=bytearray(data); at=rng.randrange(len(data)); broken[at]^=rng.randrange(1,256)
            file=self.folder/'mutated.pcapng'; file.write_bytes(broken)
            result=subprocess.run([str(self.binary),str(file),'0'],capture_output=True,text=True,timeout=10)
            self.assertIn(result.returncode,[0,2],result.stderr)

    def test_duplicate_instances_and_step_limit(self):
        duplicate=[tx(16,10,0,255,255,0,40),rx(17,6,10,0,15,0,240,255)]
        self.assertIn('Multiple service',self.run_capture(pcapng([connect(),*discovery,*duplicate,tx(10,3,0),rx(11,1)]),ok=False))
        self.assertIn('64 operations',self.run_capture(pcapng([connect(),*discovery]+[tx(82,3,0,1)]*65),ok=False))

    def test_status_burst_does_not_require_identical_notification_count(self):
        packets=[connect(),*discovery,*subscribe,tx(82,3,0,1),rx(27,3,0,4),rx(27,3,0,5),
                 tx(82,3,0,2),rx(27,3,0,6),disconnect]
        result=self.run_capture(pcapng(packets))
        self.assertEqual([s['op'] for s in result['steps']],['write','expect','write','expect'])
        self.assertEqual([s['value'] for s in result['steps'] if s['op']=='write'],['01','02'])

    def test_separate_updates_preserve_wait_with_longer_timeout(self):
        packets=[connect(),*discovery,*subscribe,tx(82,3,0,1),rx(27,3,0,4),rx(27,3,0,5),disconnect]
        data=bytearray(pcapng(packets)); at=0; frame=0
        while at<len(data):
            kind,size=struct.unpack_from('<II',data,at)
            if kind==6:
                if frame>=len(packets)-2:
                    timestamp=struct.unpack_from('<I',data,at+16)[0]
                    struct.pack_into('<I',data,at+16,timestamp+8000000)
                frame+=1
            at+=size
        result=self.run_capture(data)
        self.assertEqual([s['op'] for s in result['steps']],['write','expect','expect'])
        self.assertEqual(result['steps'][-1]['ms'],9004)

if __name__=='__main__': unittest.main()
