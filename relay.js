// =====================================================================
// SALAS ONLINE: conecta los móviles por internet a través de un servidor MQTT
// (por WebSocket). El anfitrión publica el estado de la partida y los invitados
// sus acciones; el servidor solo reenvía mensajes. Sin librerías: cliente
// MQTT 3.1.1 mínimo (QoS 0, mensajes retenidos para el estado).
//
//   const r=Relay.open({room:"KX7P2",sub:["act"],onMsg:(kind,obj)=>…,onStatus:s=>…});
//   r.pub("state",obj,true); r.close();
//
// Servidores: todos los de BROKERS a la vez (ver open). Se puede cambiar con ?broker=wss://…
// en la dirección (varios separados por comas) o guardándolo en localStorage "previa_broker" (lo usan los tests).
// =====================================================================
(function(root){
  const BROKERS=["wss://broker.emqx.io:8084/mqtt","wss://broker.hivemq.com:8884/mqtt","wss://test.mosquitto.org:8081/mqtt"];
  const PREFIX="previa/r1/";
  const CODE_CHARS="ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const enc=new TextEncoder(),dec=new TextDecoder();

  function brokers(){
    let custom=null;
    try{const m=/[?&]broker=([^&]+)/.exec(location.search);if(m)custom=decodeURIComponent(m[1]);else{const v=localStorage.getItem("previa_broker");if(v)custom=JSON.parse(v)}}catch(e){}
    return custom?String(custom).split(",").filter(Boolean):BROKERS.slice();
  }
  function newCode(){let s="";const a=new Uint32Array(5);(root.crypto||{getRandomValues:x=>x.map(()=>Math.random()*4e9)}).getRandomValues(a);for(let i=0;i<5;i++)s+=CODE_CHARS[a[i]%CODE_CHARS.length];return s}
  function cleanCode(s){return String(s||"").toUpperCase().replace(/[^A-Z0-9]/g,"").slice(0,8)}

  // ---- paquetes MQTT ----
  function str(s){const b=enc.encode(s);return [b.length>>8,b.length&255,...b]}
  function remLen(n){const o=[];do{let d=n%128;n=Math.floor(n/128);if(n>0)d|=128;o.push(d)}while(n>0);return o}
  function pkt(type,body){return new Uint8Array([type,...remLen(body.length),...body])}
  const CONNECT=id=>pkt(0x10,[...str("MQTT"),4,0x02,0,30,...str(id)]);
  const SUBSCRIBE=(pid,topics)=>pkt(0x82,[pid>>8,pid&255,...topics.flatMap(t=>[...str(t),0])]);
  function PUBLISH(topic,payload,retain){const p=typeof payload==="string"?enc.encode(payload):payload;
    const t=str(topic),body=new Uint8Array(t.length+p.length);body.set(t,0);body.set(p,t.length);
    return new Uint8Array([0x30|(retain?1:0),...remLen(body.length),...body])}
  const PING=new Uint8Array([0xC0,0]),DISCONNECT=new Uint8Array([0xE0,0]);

  // lee paquetes completos de un flujo de bytes
  function parser(onPacket){
    let buf=new Uint8Array(0);
    return function(chunk){
      const n=new Uint8Array(buf.length+chunk.length);n.set(buf);n.set(chunk,buf.length);buf=n;
      for(;;){
        if(buf.length<2)return;
        let mul=1,len=0,i=1,b;
        do{if(i>=buf.length)return;b=buf[i++];len+=(b&127)*mul;mul*=128}while(b&128);
        if(buf.length<i+len)return;
        onPacket(buf[0],buf.subarray(i,i+len));
        buf=buf.slice(i+len);
      }
    };
  }

  // Se conecta A LA VEZ a todos los servidores de la lista (v6.7): antes cada móvil usaba el primero que
  // respondía, y si uno fallaba un momento el anfitrión y el invitado podían acabar en servidores
  // distintos y no verse («No encontramos la sala»). Ahora cada mensaje sale por todos los servidores
  // conectados y lo repetido se descarta (cada mensaje lleva un id «_m»).
  function open(o){
    const room=cleanCode(o.room),list=brokers(),subs=(o.sub||[]).map(k=>PREFIX+room+"/"+k);
    const base="pv"+Math.random().toString(36).slice(2,10);
    let closed=false,pid=1,seq=0,last="";
    const seen=new Map();
    const anyOk=()=>conns.some(c=>c.ok);
    function status(){if(closed)return;const s=anyOk()?"online":conns.some(c=>c.tries>0)?"retry":"connecting";if(s===last)return;last=s;try{o.onStatus&&o.onStatus(s)}catch(e){}}
    function deliver(topic,raw){
      const kind=topic.slice((PREFIX+room+"/").length);
      let obj;try{obj=JSON.parse(raw)}catch(e){return}
      if(obj&&typeof obj==="object"&&obj._m){const k=kind+"|"+obj._m;if(seen.has(k))return;seen.set(k,1);if(seen.size>800)seen.delete(seen.keys().next().value)}
      try{o.onMsg&&o.onMsg(kind,obj)}catch(e){console.error(e)}
    }
    function Conn(url,n){
      const c={url,ok:false,tries:0,ws:null,ping:null,retry:null,queue:[]};
      function onPacket(type,body){
        const t=type>>4;
        if(t===2){ // CONNACK
          if(body[1]!==0){try{c.ws.close()}catch(e){}return}
          c.ok=true;c.tries=0;status();
          if(subs.length)c.ws.send(SUBSCRIBE(pid++,subs));
          const q=c.queue;c.queue=[];q.forEach(p=>{try{c.ws.send(p)}catch(e){}});
          try{o.onConnect&&o.onConnect()}catch(e){}
        }else if(t===3){ // PUBLISH
          const tl=(body[0]<<8)|body[1],topic=dec.decode(body.subarray(2,2+tl));
          let off=2+tl;if((type>>1)&3)off+=2; // QoS>0 trae id
          const raw=dec.decode(body.subarray(off));if(!raw)return; // retenido borrado
          deliver(topic,raw);
        }
      }
      function connect(){
        if(closed)return;
        let ws;try{ws=c.ws=new WebSocket(url,["mqtt"])}catch(e){return later()}
        ws.binaryType="arraybuffer";
        const feed=parser(onPacket);
        const to=setTimeout(()=>{if(!c.ok)try{ws.close()}catch(e){}},9000);
        ws.onopen=()=>{try{ws.send(CONNECT(base+n))}catch(e){}};
        ws.onmessage=e=>feed(new Uint8Array(e.data));
        ws.onclose=ws.onerror=()=>{clearTimeout(to);if(ws._done)return;ws._done=true;
          c.ok=false;clearInterval(c.ping);if(closed)return;status();later()};
        clearInterval(c.ping);c.ping=setInterval(()=>{if(c.ok)try{ws.send(PING)}catch(e){}},20000);
      }
      function later(){if(closed)return;c.tries++;status();clearTimeout(c.retry);c.retry=setTimeout(connect,Math.min(10000,700*c.tries))}
      c.send=p=>{if(c.ok)try{c.ws.send(p);return}catch(e){}
        if(p._r)c.queue=c.queue.filter(x=>x._k!==p._k);c.queue.push(p);if(c.queue.length>50)c.queue.shift()};
      c.close=()=>{clearInterval(c.ping);clearTimeout(c.retry);try{if(c.ok)c.ws.send(DISCONNECT);c.ws&&c.ws.close()}catch(e){}};
      c.connect=connect;
      return c;
    }
    const conns=list.map((u,i)=>Conn(u,i));
    status();conns.forEach(c=>c.connect());
    return {
      room,
      get online(){return anyOk()},
      get servers(){return conns.filter(c=>c.ok).length},
      pub(kind,obj,retain){
        if(obj&&typeof obj==="object"&&!Array.isArray(obj))obj=Object.assign({},obj,{_m:base+"."+(++seq)});
        const p=PUBLISH(PREFIX+room+"/"+kind,obj==null?"":JSON.stringify(obj),retain);p._k=kind;p._r=!!retain;
        conns.forEach(c=>c.send(p));
      },
      clear(kind){this.pub(kind,null,true)},
      close(){closed=true;conns.forEach(c=>c.close());try{o.onStatus&&o.onStatus("closed")}catch(e){}}
    };
  }
  root.Relay={open,newCode,cleanCode,brokers,PREFIX};
})(typeof window!=="undefined"?window:globalThis);
