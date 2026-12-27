"""Convert the official Real-ESRGAN .pth weights into what the browser app loads.

Usage: python convert_models.py <folder with .pth files> <output folder>

Each model becomes a small .onnx graph plus its weights as half-precision
numbers, cut into parts below Cloudflare's 25 MiB per-file limit. The browser
joins the parts and expands them back to full precision.
"""
import json, pickle, sys, zipfile, collections, pathlib
import numpy as np, onnx
from onnx import helper as h, TensorProto as T

PART = 20 * 1024 * 1024

def load_pth(path):
    z = zipfile.ZipFile(path)
    root = next(n for n in z.namelist() if n.endswith('data.pkl'))[:-len('data.pkl')]
    class U(pickle.Unpickler):
        # Only these names are allowed, so a tampered file cannot run code.
        def find_class(self, mod, name):
            if name == '_rebuild_tensor_v2':
                def f(st, off, size, stride, *a):
                    n = int(np.prod(size))
                    return st[off:off+n].reshape(size)
                return f
            if name == 'FloatStorage': return 'f4'
            if name == 'OrderedDict': return collections.OrderedDict
            raise pickle.UnpicklingError(f'{mod}.{name}')
        def persistent_load(self, pid):
            return np.frombuffer(z.read(f'{root}data/{pid[2]}'), dtype='<f4')
    d = U(z.open(root + 'data.pkl')).load()
    return d.get('params_ema', d.get('params'))

class G:
    def __init__(s, sd): s.sd, s.n, s.w, s.c, s.i = sd, [], [], [], 0
    def op(s, t, *x, **k):
        s.i += 1; o = f't{s.i}'; s.n.append(h.make_node(t, list(x), [o], **k)); return o
    def weight(s, name, arr): s.w.append((name, arr)); return name
    def const(s, name, arr): s.c.append(onnx.numpy_helper.from_array(arr, name)); return name
    def conv(s, x, p):
        return s.op('Conv', x, s.weight(p+'.weight', s.sd[p+'.weight']), s.weight(p+'.bias', s.sd[p+'.bias']),
                    kernel_shape=[3,3], pads=[1,1,1,1])
    def up(s, x, sc):
        return s.op('Resize', x, '', s.const(f'sc{len(s.c)}', np.array([1,1,sc,sc],'f4')),
                    mode='nearest', coordinate_transformation_mode='asymmetric', nearest_mode='floor')

def srvgg(sd):
    g = G(sd); x = 'input'
    last = max(int(k.split('.')[1]) for k in sd)
    for i in range(0, last, 2):
        x = g.conv(x, f'body.{i}')
        # PReLU written with basic ops so every step stays on the GPU
        r = g.op('Relu', x)
        s = g.weight(f'body.{i+1}.weight', sd[f'body.{i+1}.weight'].reshape(1,-1,1,1))
        x = g.op('Add', r, g.op('Mul', g.op('Sub', x, r), s))
    x = g.op('DepthToSpace', g.conv(x, f'body.{last}'), blocksize=4, mode='CRD')
    return g, g.op('Add', x, g.up('input', 4))

def rrdb(sd):
    g = G(sd); fifth = g.const('fifth', np.array(0.2,'f4'))
    lr = lambda x: g.op('LeakyRelu', x, alpha=0.2)
    f = x = g.conv('input', 'conv_first')
    for b in range(1 + max(int(k.split('.')[1]) for k in sd if k.startswith('body.'))):
        r = x
        for d in (1,2,3):
            fs = [x]
            for c in range(1,6):
                y = g.conv(fs[0] if c == 1 else g.op('Concat', *fs, axis=1), f'body.{b}.rdb{d}.conv{c}')
                if c < 5: fs.append(lr(y))
            x = g.op('Add', g.op('Mul', y, fifth), x)
        x = g.op('Add', g.op('Mul', x, fifth), r)
    x = g.op('Add', f, g.conv(x, 'conv_body'))
    x = lr(g.conv(g.up(x,2), 'conv_up1')); x = lr(g.conv(g.up(x,2), 'conv_up2'))
    return g, g.conv(lr(g.conv(x, 'conv_hr')), 'conv_last')

def pack(g): return np.concatenate([a.ravel() for _, a in g.w])

def write_parts(vec, name, out):
    raw = vec.astype('<f2').tobytes(); files = []
    for i in range(0, len(raw), PART):
        f = f'{name}.{i//PART}.bin'; (out/f).write_bytes(raw[i:i+PART]); files.append(f)
    return {'parts': files, 'bytes': len(raw)}

def save(g, y, name, out):
    inits, off = list(g.c), 0
    for n, a in g.w:
        t = T(); t.name = n; t.data_type = T.FLOAT; t.dims.extend(a.shape); t.data_location = T.EXTERNAL
        for k, v in (('location','weights'),('offset',off),('length',a.size*4)):
            e = t.external_data.add(); e.key, e.value = k, str(v)
        off += a.size*4; inits.append(t)
    g.n.append(h.make_node('Clip', [y, 'lo', 'hi'], ['output']))
    inits += [onnx.numpy_helper.from_array(np.array(v,'f4'), n) for n, v in (('lo',0),('hi',1))]
    m = h.make_model(h.make_graph(g.n, name,
        [h.make_tensor_value_info('input', T.FLOAT, [1,3,'h','w'])],
        [h.make_tensor_value_info('output', T.FLOAT, [1,3,'oh','ow'])], inits),
        opset_imports=[h.make_opsetid('', 17)], ir_version=8)
    (out/f'{name}.onnx').write_bytes(m.SerializeToString())

if __name__ == '__main__':
    src, out = map(pathlib.Path, sys.argv[1:3]); out.mkdir(parents=True, exist_ok=True)
    fast, y = srvgg(load_pth(src/'realesr-general-x4v3.pth'))
    keep, _ = srvgg(load_pth(src/'realesr-general-wdn-x4v3.pth'))
    save(fast, y, 'fast', out)
    best, y2 = rrdb(load_pth(src/'RealESRGAN_x4plus.pth')); save(best, y2, 'max', out)
    art, y3 = rrdb(load_pth(src/'RealESRGAN_x4plus_anime_6B.pth')); save(art, y3, 'art', out)
    json.dump({'fast': {'graph':'fast.onnx', 'weights': write_parts(pack(fast),'fast',out),
                        'keepGrain': write_parts(pack(keep),'fast-grain',out)},
               'max': {'graph':'max.onnx', 'weights': write_parts(pack(best),'max',out)},
               'art': {'graph':'art.onnx', 'weights': write_parts(pack(art),'art',out)}},
              open(out/'models.json','w'), indent=1)
