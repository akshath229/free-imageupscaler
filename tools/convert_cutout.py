"""Convert BiRefNet lite (MIT) into the background remover the browser app loads.

Usage: python convert_cutout.py <BiRefNet-general-bb_swin_v1_tiny-epoch_232.onnx> <output folder>
Needs: pip install onnx onnxsim numpy

The published file needs over 7 GB of memory, because its 20 deformable convolutions
were exported as huge index tables. They are rebuilt here with GridSample, which gives
the same numbers in about 2 GB. Weights are stored with 8 bits, scaled per channel.
"""
import gzip,json,pathlib,re,sys
import onnx,numpy as np,collections
from onnx import helper as h,numpy_helper as nh,TensorProto as T
from onnxsim import simplify
m=onnx.load(sys.argv[1]);g=m.graph
W={i.name:i for i in g.initializer}
prod={o:n for n in g.node for o in n.output}
blocks=collections.OrderedDict()
for n in g.node:
    if n.name.endswith('/offset_conv/Conv'): blocks[n.name[:-len('/offset_conv/Conv')]]=n
assert len(blocks)==20
# sizes come from shape inference on the fixed 1024 input
new=[];drop=set();ini=[]
def const(a,name): ini.append(nh.from_array(a,name));return name
sizes={}
def build(p,off,size):
    x=off.input[0];w=nh.to_array(W[[k for k in W if k==off.input[1].replace('offset_conv','regular_conv')][0]]);O,C,k,_=w.shape;H=Wd=size
    mod=next(n for n in g.node if n.name==p+'/modulator_conv/Conv')
    out=[];q=p.replace('/','_')
    def op(t,i,**a):
        o=f'{q}_{len(out)}';out.append(h.make_node(t,i,[o],name=o,**a));return o
    s=op('Mul',[op('Sigmoid',[mod.output[0]]),const(np.float32(2),q+'two')])
    c=k//2;tot=None
    sc=const(np.array([2/(Wd-1),2/(H-1)],'f4'),q+'sc')
    for r in range(k):
        ax=const(np.array([1]),q+f'ax{r}')
        of=op('Slice',[off.output[0],const(np.array([2*k*r]),q+f'a{r}'),const(np.array([2*k*(r+1)]),q+f'b{r}'),ax])
        of=op('Reshape',[of,const(np.array([k,2,H,Wd]),q+f's{r}')])
        of=op('Gather',[of,const(np.array([1,0]),q+f'f{r}')],axis=1)      # (dy,dx) -> (dx,dy)
        of=op('Reshape',[op('Transpose',[of],perm=[2,3,0,1]),const(np.array([1,H,Wd*k,2]),q+f't{r}')])
        X=np.zeros((1,1,Wd*k,2),'f4');X[0,0,:,0]=(np.arange(Wd)[:,None]+np.arange(k)-c).ravel()*2/(Wd-1)-1
        Y=np.zeros((1,H,1,2),'f4');Y[0,:,0,1]=(np.arange(H)+r-c)*2/(H-1)-1
        gr=op('Add',[op('Add',[op('Mul',[of,sc]),const(X,q+f'X{r}')]),const(Y,q+f'Y{r}')])
        sm=op('GridSample',[x,gr],mode='bilinear',padding_mode='zeros',align_corners=1)
        mo=op('Slice',[s,const(np.array([k*r]),q+f'c{r}'),const(np.array([k*(r+1)]),q+f'd{r}'),ax])
        mo=op('Reshape',[op('Transpose',[mo],perm=[0,2,3,1]),const(np.array([1,1,H,Wd*k]),q+f'u{r}')])
        y=op('Conv',[op('Mul',[sm,mo]),const(w[:,:,r:r+1,:].copy(),q+f'w{r}')],kernel_shape=[1,k],strides=[1,k])
        tot=y if tot is None else op('Add',[tot,y])
    return out,mod,tot
S={'squeeze':32,'decoder_block4':32,'decoder_block3':64,'decoder_block2':128,'decoder_block1':256}
ends={}
for p,off in blocks.items():
    size=next(v for a,v in S.items() if a in p)
    o,mod,res=build(p,off,size)
    bn=next(n for n in g.node if n.name.startswith(p.rsplit('/',1)[0]+'/bn'))
    last=bn.input[0]; assert prod[last].name.startswith(p),prod[last].name
    bn.input[0]=res
    blocks[p]=(off.name,mod.name,o)
order=[]
for n in g.node:
    order.append(n)
# insert each block right after its modulator conv or offset conv, whichever is later
idx={n.name:i for i,n in enumerate(order)};ins=collections.defaultdict(list)
for p,(a,b,o) in blocks.items(): ins[max(idx[a],idx[b])]+=o
nodes=[]
for i,n in enumerate(order): nodes.append(n);nodes+=ins.get(i,[])
g.initializer.extend(ini)
# keep only what the last output needs
outname=g.output[-1].name if len(g.output)>1 else g.output[0].name
need={outname};keep=[]
for n in reversed(nodes):
    if any(o in need for o in n.output): keep.append(n);need|=set(i for i in n.input if i)
del g.node[:];g.node.extend(reversed(keep))
fin=[o for o in g.output if o.name==outname];del g.output[:];g.output.extend(fin)
used=[i for i in g.initializer if i.name in need];del g.initializer[:];g.initializer.extend(used)
del g.value_info[:]
m,ok=simplify(m);assert ok;g=m.graph
pr={x:n for n in g.node for x in n.output};A=lambda n:{x.name:h.get_attribute_value(x) for x in n.attribute}
rep={};alias={}
for n in g.node:
    if n.op_type=='Concat' and len(n.input)>8:
        inner=[pr[pr[i].input[0]] for i in n.input];outer=pr[inner[0].input[0]];k=len(outer.output);ph=1024//k
        i0=(list(outer.output).index(inner[0].input[0]),list(inner[0].output).index(pr[n.input[0]].input[0]));i1=(list(outer.output).index(inner[1].input[0]),list(inner[1].output).index(pr[n.input[1]].input[0]))
        colfirst=i1[0]==1   # the column (last axis) index moves fastest
        for q,i in enumerate(n.input):
            c=list(outer.output).index(inner[q].input[0]);r=list(inner[q].output).index(pr[i].input[0]);assert q==(r*k+c if colfirst else c*k+r)
        o=n.output[0];g.initializer.extend([nh.from_array(np.array([3,k,ph,k,ph]),o+'_a'),nh.from_array(np.array([1,3*k*k,ph,ph]),o+'_b')])
        rep[n.name]=[h.make_node('Reshape',[outer.input[0],o+'_a'],[o+'_1'],name=o+'_r'),h.make_node('Transpose',[o+'_1'],[o+'_2'],name=o+'_t',perm=[1,3,0,2,4] if colfirst else [3,1,0,2,4]),h.make_node('Reshape',[o+'_2',o+'_b'],[o],name=o+'_q')]
nodes=[]
for n in g.node: nodes+=rep.get(n.name,[n]) if n.name in rep else [n]
need={g.output[0].name};keep=[]
for n in reversed(nodes):
    if any(o in need for o in n.output): keep.append(n);need|={i for i in n.input if i}
del g.node[:];g.node.extend(reversed(keep))
u=[i for i in g.initializer if i.name in need];del g.initializer[:];g.initializer.extend(u);del g.value_info[:]
# finish with a sigmoid so the app gets 0..1
out=g.output[0].name;g.node.append(h.make_node('Sigmoid',[out],['alpha']));g.output[0].name='alpha';g.input[0].name;
g.input[0].name='image'
for n in g.node:
    for i,x in enumerate(n.input):
        if x=='input_image': n.input[i]='image'
# Weights go to one file; small constants stay in the graph at full precision
raw=[];layout=[];off=0
for i in g.initializer:
    a=nh.to_array(i)
    if a.dtype!=np.float32 or a.size<=16 or re.search(r'(X|Y)\d$|sc$',i.name): continue
    dims=list(a.shape)
    if a.ndim>=2 and a.size>4096:
        f=a.reshape(a.shape[0],-1);sc=np.maximum(abs(f).max(1,keepdims=True),1e-12)/127
        raw+=[sc.astype('<f4').tobytes(),np.round(f/sc).astype('i1').tobytes()];layout.append([a.shape[0],a.size])
    else: raw.append(a.astype('<f4').tobytes());layout.append([0,a.size])
    name=i.name;i.Clear();i.name=name;i.data_type=T.FLOAT;i.dims.extend(dims);i.data_location=T.EXTERNAL
    for k,v in (('location','weights'),('offset',off),('length',a.size*4)):
        e=i.external_data.add();e.key,e.value=k,str(v)
    off+=a.size*4
out=pathlib.Path(sys.argv[2]);raw=b''.join(raw);P=20*1024*1024;parts=[]
g_=gzip.compress(m.SerializeToString(),9);(out/'cut-graph.bin').write_bytes(g_)
for i in range(0,len(raw),P): parts.append(f'cut.{i//P}.bin');(out/parts[-1]).write_bytes(raw[i:i+P])
json.dump({'graph':'cut-graph.bin','parts':parts,'bytes':len(raw)+len(g_),'layout':layout},open(out/'cut.json','w'))
print(parts,len(raw)/1e6,'MB')
