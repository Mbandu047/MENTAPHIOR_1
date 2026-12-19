"""Local-only MetaTrader 5 bridge for quotes, positions, orders, candles, and guarded execution.

Requires Windows, the MetaTrader 5 terminal, and the official MetaTrader5
Python package. Execution requests require a separate preview and confirmation.
"""
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import secrets
import time
import bisect
from pathlib import Path
from urllib.parse import urlparse, parse_qs
import sys

try:
    import MetaTrader5 as mt5
except ImportError:
    print("Missing dependency. Install the official MetaTrader5 package into this Python environment.", file=sys.stderr)
    raise

HOST = "127.0.0.1"
PORT = int(os.environ.get("MENTAPHOR_MT5_PORT", "4180"))
TERMINAL = Path(os.environ.get("MT5_TERMINAL", r"C:\Program Files\MetaTrader 5\terminal64.exe"))


def iso(value):
    if value is None:
        return None
    return datetime.fromtimestamp(value, tz=timezone.utc).isoformat()


def account():
    info = mt5.account_info()
    if info is None:
        return None
    return {"login": info.login, "server": info.server, "currency": info.currency,"tradeMode":info.trade_mode,
            "balance": info.balance, "equity": info.equity, "profit": info.profit,
            "margin": info.margin, "marginFree": info.margin_free, "leverage": info.leverage}


def positions():
    rows = mt5.positions_get()
    if rows is None:
        raise RuntimeError(f"positions_get failed: {mt5.last_error()}")
    return [{"ticket": p.ticket, "symbol": p.symbol,"digits":(mt5.symbol_info(p.symbol).digits if mt5.symbol_info(p.symbol) else 5),"volumeMin":(mt5.symbol_info(p.symbol).volume_min if mt5.symbol_info(p.symbol) else 0.01),"volumeStep":(mt5.symbol_info(p.symbol).volume_step if mt5.symbol_info(p.symbol) else 0.01),
             "direction": "BUY" if p.type == mt5.POSITION_TYPE_BUY else "SELL",
             "volume": p.volume, "priceOpen": p.price_open, "priceCurrent": p.price_current,
             "stopLoss": p.sl, "takeProfit": p.tp, "profit": p.profit,
             "swap": p.swap, "openedAt": iso(p.time)} for p in rows]


def active_orders():
    rows = mt5.orders_get()
    if rows is None:
        raise RuntimeError(f"orders_get failed: {mt5.last_error()}")
    names = {
        mt5.ORDER_TYPE_BUY_LIMIT: "BUY LIMIT", mt5.ORDER_TYPE_SELL_LIMIT: "SELL LIMIT",
        mt5.ORDER_TYPE_BUY_STOP: "BUY STOP", mt5.ORDER_TYPE_SELL_STOP: "SELL STOP",
        mt5.ORDER_TYPE_BUY_STOP_LIMIT: "BUY STOP LIMIT", mt5.ORDER_TYPE_SELL_STOP_LIMIT: "SELL STOP LIMIT",
    }
    return [{"ticket": o.ticket, "symbol": o.symbol,"digits":(mt5.symbol_info(o.symbol).digits if mt5.symbol_info(o.symbol) else 5), "type": names.get(o.type, f"ORDER {o.type}"),
             "volume": o.volume_current, "volumeInitial": o.volume_initial,
             "priceOpen": o.price_open, "priceCurrent": o.price_current,
             "stopLoss": o.sl, "takeProfit": o.tp, "setupAt": iso(o.time_setup)} for o in rows]


def deals(days=30):
    end = datetime.now(timezone.utc)
    start = end - timedelta(days=max(1, min(int(days), 3650)))
    rows = mt5.history_deals_get(start, end)
    if rows is None:
        raise RuntimeError(f"history_deals_get failed: {mt5.last_error()}")
    return [{"ticket": d.ticket, "order": d.order, "positionId": d.position_id,
             "symbol": d.symbol, "type": d.type, "entry": d.entry,
             "volume": d.volume, "price": d.price, "commission": d.commission,
             "swap": d.swap, "profit": d.profit, "time": iso(d.time), "comment": d.comment}
            for d in rows]


def initialize():
    if not mt5.initialize(path=str(TERMINAL), timeout=10_000):
        return False, f"initialize failed: {mt5.last_error()}"
    return True, None


TIMEFRAMES = {"M1":mt5.TIMEFRAME_M1,"M2":mt5.TIMEFRAME_M2,"M3":mt5.TIMEFRAME_M3,"M5":mt5.TIMEFRAME_M5,"M15":mt5.TIMEFRAME_M15,
              "M30":mt5.TIMEFRAME_M30,"H1":mt5.TIMEFRAME_H1,"H4":mt5.TIMEFRAME_H4,
              "D1":mt5.TIMEFRAME_D1,"W1":mt5.TIMEFRAME_W1,"MN1":mt5.TIMEFRAME_MN1}
PREVIEWS = {}
DEPTH_SUBSCRIPTIONS = set()
NEWS_STUDY_CACHE = {}


def chart_bars(symbol, timeframe, count):
    if not symbol or len(symbol)>32 or any(c not in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-" for c in symbol):
        raise ValueError("Invalid broker symbol.")
    tf=TIMEFRAMES.get(timeframe)
    if tf is None: raise ValueError("Unsupported timeframe.")
    count=max(20,min(int(count),5000))
    info=mt5.symbol_info(symbol)
    if info is None: raise ValueError("Symbol not found in this MT5 account.")
    if not info.visible and not mt5.symbol_select(symbol,True): raise ValueError("Could not select symbol in MT5.")
    rows=mt5.copy_rates_from_pos(symbol,tf,0,count)
    if rows is None: raise RuntimeError(f"copy_rates_from_pos failed: {mt5.last_error()}")
    tick=mt5.symbol_info_tick(symbol)
    quote={"bid":float(tick.bid),"ask":float(tick.ask),"time":iso(tick.time)} if tick else None
    return {"symbol":symbol,"timeframe":timeframe,"digits":info.digits,"point":info.point,"quote":quote,
            "bars":[{"time":int(b["time"]),"open":float(b["open"]),"high":float(b["high"]),
                      "low":float(b["low"]),"close":float(b["close"]),
                      "volume":int(b["tick_volume"])} for b in rows]}


def live_quotes(symbols):
    quotes=[]
    for symbol in symbols:
        if not symbol or len(symbol)>32 or any(c not in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-" for c in symbol):
            continue
        info=mt5.symbol_info(symbol)
        if info is None or (not info.visible and not mt5.symbol_select(symbol,True)):
            quotes.append({"symbol":symbol,"available":False,"error":"Symbol unavailable in this MT5 account."})
            continue
        tick=mt5.symbol_info_tick(symbol)
        if tick is None:
            quotes.append({"symbol":symbol,"available":False,"error":"No live quote from MT5."})
            continue
        quotes.append({"symbol":symbol,"available":True,"bid":float(tick.bid),"ask":float(tick.ask),
                       "time":iso(tick.time),"digits":info.digits,"point":info.point})
    return {"connected":True,"quotes":quotes,"updatedAt":datetime.now(timezone.utc).isoformat()}


def market_depth(symbol):
    if not symbol or len(symbol)>32 or any(c not in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-" for c in symbol):
        raise ValueError("Enter a valid broker symbol.")
    info=mt5.symbol_info(symbol)
    if info is None or (not info.visible and not mt5.symbol_select(symbol,True)):
        return {"available":False,"symbol":symbol,"error":"Symbol is unavailable in this MT5 account.","levels":[]}
    if symbol not in DEPTH_SUBSCRIPTIONS:
        if not mt5.market_book_add(symbol):
            return {"available":False,"symbol":symbol,"error":f"Broker or symbol does not provide market depth ({mt5.last_error()}).","levels":[]}
        DEPTH_SUBSCRIPTIONS.add(symbol)
    rows=mt5.market_book_get(symbol)
    if rows is None:
        return {"available":False,"symbol":symbol,"error":f"No depth data from broker ({mt5.last_error()}).","levels":[]}
    levels=[]
    for item in rows:
        side="BID" if item.type in (getattr(mt5,"BOOK_TYPE_BUY",2),getattr(mt5,"BOOK_TYPE_BUY_MARKET",0)) else "ASK"
        levels.append({"side":side,"price":float(item.price),"volume":float(getattr(item,"volume_real",0) or item.volume)})
    levels.sort(key=lambda x:x["price"],reverse=True)
    return {"available":bool(levels),"symbol":symbol,"digits":info.digits,"levels":levels[:40],"updatedAt":datetime.now(timezone.utc).isoformat(),"error":None if levels else "Broker returned an empty depth book."}


def footprint_data(symbol, timeframe, count=12):
    """Build a per-price ladder from broker trade ticks when available.

    If the broker sends only quote ticks, return an explicitly labelled
    uptick/downtick count proxy rather than misrepresenting it as trade volume.
    """
    timeframe=str(timeframe).upper()
    if timeframe not in ("M1","M5","M15"):
        raise ValueError("Footprint view supports M1, M5 and M15 candles.")
    if not symbol or len(symbol)>32 or any(c not in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-" for c in symbol):
        raise ValueError("Invalid broker symbol.")
    info=mt5.symbol_info(symbol)
    if info is None or (not info.visible and not mt5.symbol_select(symbol,True)):
        raise ValueError("Symbol is unavailable in this MT5 account.")
    tf=TIMEFRAMES[timeframe];durations={"M1":60,"M5":300,"M15":900};seconds=durations[timeframe]
    rates=mt5.copy_rates_from_pos(symbol,tf,1,max(4,min(int(count),20)))
    if rates is None or len(rates)<2: raise RuntimeError(f"Not enough closed {timeframe} candles for footprint data.")
    starts=[int(r["time"]) for r in rates];end=starts[-1]+seconds
    ticks=mt5.copy_ticks_range(symbol,datetime.fromtimestamp(starts[0],timezone.utc),datetime.fromtimestamp(end,timezone.utc),mt5.COPY_TICKS_ALL)
    if ticks is None: raise RuntimeError(f"MT5 tick history unavailable: {mt5.last_error()}")
    step=float(getattr(info,"trade_tick_size",0) or info.point or 0.00001);digits=int(info.digits)
    ladders=[{} for _ in rates];estimates=[{} for _ in rates];last_mid=None;classified=0;actual_volume=0.0;tick_count=0
    buy_flag=getattr(mt5,"TICK_FLAG_BUY",16);sell_flag=getattr(mt5,"TICK_FLAG_SELL",32)
    for tick in ticks:
        tmsc=int(tick["time_msc"]);stamp=tmsc//1000;idx=bisect.bisect_right(starts,stamp)-1
        if idx<0 or idx>=len(rates) or stamp>=starts[idx]+seconds: continue
        price=float(tick["last"] or 0);vol=float(tick["volume_real"] or tick["volume"] or 0);flags=int(tick["flags"])
        if price>0 and vol>0 and flags&(buy_flag|sell_flag):
            key=round(price/step)*step;row=ladders[idx].setdefault(key,{"price":round(key,digits),"bidVolume":0.0,"askVolume":0.0,"unclassifiedVolume":0.0,"ticks":0})
            if flags&buy_flag: row["askVolume"]+=vol;classified+=1
            elif flags&sell_flag: row["bidVolume"]+=vol;classified+=1
            row["ticks"]+=1;actual_volume+=vol
        else:
            bid=float(tick["bid"] or 0);ask=float(tick["ask"] or 0);mid=(bid+ask)/2 if bid>0 and ask>0 else (price or bid or ask)
            if mid<=0: continue
            key=round(mid/step)*step;row=estimates[idx].setdefault(key,{"price":round(key,digits),"bidVolume":0.0,"askVolume":0.0,"unclassifiedVolume":0.0,"ticks":0})
            if price>0 and vol>0: row["unclassifiedVolume"]+=vol
            if last_mid is not None:
                if mid>last_mid: row["askVolume"]+=1
                elif mid<last_mid: row["bidVolume"]+=1
            row["ticks"]+=1;tick_count+=1;last_mid=mid
    mode="broker_trade_volume" if classified else ("quote_tick_estimate" if tick_count else "unavailable")
    if not classified: ladders=estimates
    result=[]
    for rate,levels in zip(rates,ladders):
        ordered=sorted(levels.values(),key=lambda x:x["price"],reverse=True)
        for row in ordered: row["delta"]=row["askVolume"]-row["bidVolume"]
        result.append({"time":int(rate["time"]),"open":float(rate["open"]),"high":float(rate["high"]),"low":float(rate["low"]),"close":float(rate["close"]),"levels":ordered,"delta":sum(x["delta"] for x in ordered),"total":sum(x["bidVolume"]+x["askVolume"]+x["unclassifiedVolume"] for x in ordered)})
    label="Broker trade volume by aggressor side" if mode=="broker_trade_volume" else "Estimated quote upticks/downticks · not traded volume" if mode=="quote_tick_estimate" else "Broker supplied no usable tick history"
    return {"symbol":symbol,"timeframe":timeframe,"mode":mode,"label":label,"approximate":mode!="broker_trade_volume","digits":digits,"priceStep":step,"bars":result,"tickCount":len(ticks),"updatedAt":datetime.now(timezone.utc).isoformat()}


def analysis_bundle(symbol):
    frames={}
    for tf in ("MN1","W1","D1","H4","H1","M30","M15","M5","M1"):
        data=chart_bars(symbol,tf,180 if tf=="MN1" else 260)
        frames[tf]=data["bars"]
    latest=mt5.symbol_info_tick(symbol)
    info=mt5.symbol_info(symbol)
    if latest is None or info is None:
        raise RuntimeError(f"Live quote is unavailable for {symbol}.")
    return {"symbol":symbol,"digits":info.digits,"point":info.point,"quote":{
        "bid":float(latest.bid),"ask":float(latest.ask),"time":iso(latest.time)},
        "timeframes":frames,"receivedAt":datetime.now(timezone.utc).isoformat()}


def calendar_feed():
    """Read the read-only calendar snapshot published by the terminal EA."""
    ti=mt5.terminal_info()
    if ti is None or not getattr(ti,"commondata_path",None):
        return {"connected":False,"error":"MT5 terminal common data folder is unavailable.","events":[]}
    feed=Path(ti.commondata_path)/"Files"/"MentaphiorCalendar.json"
    try:
        raw=feed.read_bytes()
        try:
            content=raw.decode("utf-8-sig")
        except UnicodeDecodeError:
            # MQL5 FILE_ANSI uses the terminal machine's Windows code page.
            content=raw.decode("cp1252",errors="replace")
        data=json.loads(content)
        return {"connected":True,**data}
    except FileNotFoundError:
        return {"connected":False,"error":"Calendar feed not found. Install and attach the Mentaphior calendar publisher EA in MT5.","events":[]}
    except Exception as exc:
        return {"connected":False,"error":f"Calendar feed could not be read: {exc}","events":[]}


def news_market_study(data):
    """Measure MT5 M15 price response around calendar releases using broker history."""
    raw_symbols=data.get("symbols",[])
    if not isinstance(raw_symbols,list) or not raw_symbols or len(raw_symbols)>8:
        raise ValueError("Choose between 1 and 8 broker symbols for the news study.")
    symbols=[]
    for raw in raw_symbols:
        symbol=str(raw).strip().upper()
        if not symbol or len(symbol)>32 or any(c not in "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-" for c in symbol):
            continue
        if symbol not in symbols: symbols.append(symbol)
    raw_events=data.get("events",[])
    if not isinstance(raw_events,list) or len(raw_events)>180:
        raise ValueError("News study accepts at most 180 historical releases per run.")
    events=[]
    for item in raw_events:
        if not isinstance(item,dict): continue
        try: timestamp=int(item.get("time",0))
        except (TypeError,ValueError): continue
        if timestamp<=0 or timestamp>int(time.time()): continue
        event={"id":str(item.get("id","")),"time":timestamp,"currency":str(item.get("currency","")),"name":str(item.get("event",item.get("name",""))),"impact":str(item.get("impact","")),"actual":item.get("actual"),"forecast":item.get("forecast")}
        if event["actual"] in (None,"") or event["forecast"] in (None,""): continue
        events.append(event)
    events=sorted({(e["id"],e["time"]):e for e in events}.values(),key=lambda x:x["time"])[-180:]
    if not events: return {"connected":True,"symbols":{},"eventCount":0,"updatedAt":datetime.now(timezone.utc).isoformat()}
    result={}
    for symbol_index,symbol in enumerate(symbols):
        info=mt5.symbol_info(symbol)
        if info is None: continue
        if not info.visible and not mt5.symbol_select(symbol,True): continue
        pip=float(info.point)*(10 if int(info.digits) in (3,5) else 1)
        rows=[]
        symbol_events=events if symbol_index==0 else events[-30:]
        for event in symbol_events:
            key=(symbol,event["id"],event["time"]) 
            cached=NEWS_STUDY_CACHE.get(key)
            if cached and time.time()-cached["cachedAt"]<43200:
                rows.append(cached["value"]);continue
            start=datetime.fromtimestamp(event["time"]-14400,tz=timezone.utc)
            end=datetime.fromtimestamp(event["time"]+16200,tz=timezone.utc)
            rates=mt5.copy_rates_range(symbol,mt5.TIMEFRAME_M15,start,end)
            if rates is None or len(rates)<2:
                continue
            bars=[{"time":int(b["time"]),"open":float(b["open"]),"high":float(b["high"]),"low":float(b["low"]),"close":float(b["close"]),"volume":int(b["tick_volume"])} for b in rates]
            before=[b for b in bars if b["time"]<event["time"]]
            if not before: continue
            anchor=before[-1]["close"]
            baseline=before[-16:]
            baseline_ranges=sorted(max(0,b["high"]-b["low"]) for b in baseline)
            normal_range=baseline_ranges[len(baseline_ranges)//2] if baseline_ranges else 0
            after=[b for b in bars if b["time"]>=event["time"] and b["time"]<=event["time"]+14400]
            if not after: continue
            pre_high=max((b["high"] for b in before[-16:]),default=anchor)
            pre_low=min((b["low"] for b in before[-16:]),default=anchor)
            p15=next((b for b in after if b["time"]>=event["time"]+900),None)
            h1=next((b for b in after if b["time"]>=event["time"]+3600),None)
            h4=next((b for b in after if b["time"]>=event["time"]+14400),None)
            hour=after[:4];event_high=max(b["high"] for b in hour);event_low=min(b["low"] for b in hour)
            move=lambda b:round((b["close"]-anchor)/pip,2) if b else None
            value={**event,"symbol":symbol,"anchor":anchor,"pipSize":pip,"move15mPips":move(p15),"move1hPips":move(h1),"move4hPips":move(h4),"range1hPips":round((event_high-event_low)/pip,2),"normalM15RangePips":round(normal_range/pip,2),"rangeVsBaseline":round((event_high-event_low)/max(normal_range*4,info.point),2),"breakAbovePreEventRange":event_high>pre_high,"breakBelowPreEventRange":event_low<pre_low,"barsBefore":len(before),"barsAfter":len(after)}
            NEWS_STUDY_CACHE[key]={"cachedAt":time.time(),"value":value};rows.append(value)
        result[symbol]=rows
    return {"connected":True,"symbols":result,"eventCount":len(events),"updatedAt":datetime.now(timezone.utc).isoformat(),"source":"MT5 M15 broker candles","firstEventTime":events[0]["time"],"lastEventTime":events[-1]["time"]}


def market_order_preview(data):
    symbol=str(data.get("symbol", "")).strip()
    direction=str(data.get("direction", "")).upper()
    volume=float(data.get("volume", 0))
    sl=float(data.get("stopLoss", 0))
    tp=float(data.get("takeProfit", 0))
    if direction not in ("BUY","SELL") or not 0<volume<=100 or sl<=0 or tp<=0:
        raise ValueError("Enter direction, valid lot size, stop loss, and take profit.")
    info=mt5.symbol_info(symbol)
    if info is None or info.trade_mode != mt5.SYMBOL_TRADE_MODE_FULL:
        raise ValueError("Symbol is unavailable or trading is disabled by the broker.")
    if not info.visible and not mt5.symbol_select(symbol,True): raise ValueError("Could not select symbol in MT5.")
    tick=mt5.symbol_info_tick(symbol)
    if tick is None or datetime.now(timezone.utc).timestamp()-tick.time>180:
        raise ValueError("No recent market quote is available for this symbol.")
    if volume<info.volume_min or volume>info.volume_max or abs(round(volume/info.volume_step)*info.volume_step-volume)>1e-8:
        raise ValueError(f"Volume must be between {info.volume_min} and {info.volume_max} in steps of {info.volume_step}.")
    buy=direction=="BUY"
    price=tick.ask if buy else tick.bid
    if (buy and not (sl<price<tp)) or (not buy and not (tp<price<sl)):
        raise ValueError("Stop loss and take profit must be on the correct sides of the current price.")
    min_distance=info.trade_stops_level*info.point
    if min(abs(price-sl),abs(tp-price))<min_distance: raise ValueError("Stop loss or take profit is inside the broker's minimum stop distance.")
    order_type=mt5.ORDER_TYPE_BUY if buy else mt5.ORDER_TYPE_SELL
    risk=mt5.order_calc_profit(order_type,symbol,volume,price,sl)
    reward=mt5.order_calc_profit(order_type,symbol,volume,price,tp)
    margin=mt5.order_calc_margin(order_type,symbol,volume,price)
    if risk is None or reward is None or margin is None: raise RuntimeError(f"MT5 estimate failed: {mt5.last_error()}")
    risk=abs(float(risk)); reward=abs(float(reward))
    return {"symbol":symbol,"direction":direction,"volume":volume,"entryPrice":price,"stopLoss":sl,
            "takeProfit":tp,"estimatedRisk":risk,"estimatedReward":reward,
            "riskReward":reward/risk if risk else None,"marginRequired":float(margin),"point":info.point,
            "currency":account()["currency"],"accountMode":account()["tradeMode"],"quoteTime":iso(tick.time)}


def close_preview(ticket, volume=None):
    positions=mt5.positions_get(ticket=int(ticket))
    if not positions: raise ValueError("Position not found or already closed.")
    p=positions[0]
    requested=float(volume) if volume is not None else float(p.volume)
    info=mt5.symbol_info(p.symbol)
    if requested<=0 or requested>p.volume+1e-9 or requested<info.volume_min or abs(round(requested/info.volume_step)*info.volume_step-requested)>1e-8:
        raise ValueError(f"Close volume must be between {info.volume_min} and {p.volume} lots in steps of {info.volume_step}.")
    remaining=round(float(p.volume)-requested,8)
    if remaining>1e-8 and (remaining<info.volume_min or abs(round(remaining/info.volume_step)*info.volume_step-remaining)>1e-8):
        raise ValueError(f"That partial close would leave {remaining} lots, below the broker's valid remaining volume. Choose another close amount or close the full position.")
    return {"ticket":p.ticket,"symbol":p.symbol,"direction":"BUY" if p.type==mt5.POSITION_TYPE_BUY else "SELL",
            "volume":requested,"positionVolume":p.volume,"currentPrice":p.price_current,"profit":p.profit,"swap":p.swap,
            "currency":account()["currency"],"accountMode":account()["tradeMode"]}


def modify_preview(ticket, stop_loss):
    positions=mt5.positions_get(ticket=int(ticket))
    if not positions: raise ValueError("Position not found or already closed.")
    p=positions[0]; info=mt5.symbol_info(p.symbol); tick=mt5.symbol_info_tick(p.symbol); sl=float(stop_loss)
    if sl<=0 or tick is None: raise ValueError("Enter a valid stop price and confirm a current broker quote.")
    buy=p.type==mt5.POSITION_TYPE_BUY
    if (buy and sl>=tick.bid) or (not buy and sl<=tick.ask): raise ValueError("Stop loss must remain on the protective side of the live quote.")
    if p.sl and (buy and sl<float(p.sl)-info.point/2 or not buy and sl>float(p.sl)+info.point/2): raise ValueError("The requested stop would increase risk by moving away from the current stop.")
    if abs((tick.bid if buy else tick.ask)-sl)<info.trade_stops_level*info.point: raise ValueError("Stop loss is inside the broker's minimum stop distance.")
    return {"ticket":p.ticket,"symbol":p.symbol,"direction":"BUY" if buy else "SELL","volume":p.volume,
            "oldStopLoss":p.sl,"newStopLoss":sl,"takeProfit":p.tp,"currentPrice":p.price_current,
            "currency":account()["currency"],"accountMode":account()["tradeMode"]}


def modify_position(ticket, stop_loss):
    p=mt5.positions_get(ticket=int(ticket))
    if not p: return {"confirmed":False,"stage":"check","sent":False,"error":"Position not found or already closed."}
    pos=p[0]; preview=modify_preview(ticket,stop_loss)
    request={"action": .TRADE_ACTION_SLTP,"symbol":pos.symbol,"position":pos.ticket,"sl":preview["newStopLoss"],"tp":pos.tp}
    try: check=mt5.order_check(request)
    except Exception as exc: return {"confirmed":False,"stage":"check","sent":False,"error":str(exc)}
    if check is None or check.retcode not in (0,mt5.TRADE_RETCODE_DONE):
        return {"confirmed":False,"stage":"check","sent":False,"retcode":getattr(check,"retcode",None),"comment":getattr(check,"comment",str(mt5.last_error()))}
    try: result=mt5.order_send(request)
    except Exception as exc: return {"confirmed":False,"stage":"send","outcomeUnknown":True,"error":str(exc)}
    if result is None:return {"confirmed":False,"stage":"send","outcomeUnknown":True,"error":str(mt5.last_error())}
    return {"confirmed":result.retcode==mt5.TRADE_RETCODE_DONE,"stage":"send","retcode":result.retcode,"comment":result.comment}


def risk_calculation(data):
    symbol=str(data.get("symbol","")).strip(); direction=str(data.get("direction","BUY")).upper()
    entry=float(data.get("entry",0)); stop=float(data.get("stopLoss",0)); target=float(data.get("takeProfit",0) or 0); cash=float(data.get("riskAmount",0))
    if direction not in ("BUY","SELL") or entry<=0 or stop<=0 or cash<=0 or (direction=="BUY" and stop>=entry) or (direction=="SELL" and stop<=entry):
        raise ValueError("Enter a valid symbol, direction, entry, protective stop, and positive risk amount.")
    info=mt5.symbol_info(symbol); tick=mt5.symbol_info_tick(symbol)
    if info is None or tick is None: raise ValueError("Symbol quote is unavailable from MT5.")
    typ=mt5.ORDER_TYPE_BUY if direction=="BUY" else mt5.ORDER_TYPE_SELL
    per_lot=mt5.order_calc_profit(typ,symbol,1.0,entry,stop)
    reward=mt5.order_calc_profit(typ,symbol,1.0,entry,target) if target>0 and ((direction=="BUY" and target>entry) or (direction=="SELL" and target<entry)) else None
    spread_cost=mt5.order_calc_profit(typ,symbol,1.0,tick.ask if direction=="BUY" else tick.bid,tick.bid if direction=="BUY" else tick.ask)
    if per_lot is None: raise RuntimeError(f"MT5 risk estimate failed: {mt5.last_error()}")
    raw=cash/abs(float(per_lot)); volume=int(raw/info.volume_step+1e-8)*info.volume_step
    volume=round(volume,8); valid=volume>=info.volume_min and volume<=info.volume_max
    return {"symbol":symbol,"direction":direction,"entry":entry,"stopLoss":stop,"riskAmount":cash,
            "riskPerLot":abs(float(per_lot)),"rewardPerLot":abs(float(reward)) if reward is not None else None,"volume":volume if valid else None,"estimatedRisk":volume*abs(float(per_lot)) if valid else None,
            "estimatedReward":volume*abs(float(reward)) if valid and reward is not None else None,"riskReward":abs(float(reward))/abs(float(per_lot)) if reward is not None and per_lot else None,
            "spreadCostPerLot":abs(float(spread_cost)) if spread_cost is not None else None,"volumeMin":info.volume_min,
            "volumeMax":info.volume_max,"volumeStep":info.volume_step,"currency":account()["currency"],"quoteTime":iso(tick.time)}



def audit_calculation(data):
    symbol=str(data.get("symbol","")).strip().upper();direction=str(data.get("direction","BUY")).upper()
    entry=float(data.get("entry",0));stop=float(data.get("stopLoss",0));target=float(data.get("takeProfit",0) or 0);volume=float(data.get("volume",0))
    spread_pips=max(0.0,float(data.get("spreadPips",0) or 0));commission=max(0.0,float(data.get("commissionPerLot",0) or 0))
    if direction not in ("BUY","SELL") or not symbol or entry<=0 or stop<=0 or volume<=0 or (direction=="BUY" and stop>=entry) or (direction=="SELL" and stop<=entry):
        raise ValueError("Enter a valid instrument, direction, entry, protective stop and position size.")
    info=mt5.symbol_info(symbol)
    if info is None: raise ValueError("Instrument is unavailable in the connected MT5 account.")
    typ=mt5.ORDER_TYPE_BUY if direction=="BUY" else mt5.ORDER_TYPE_SELL
    raw_risk=mt5.order_calc_profit(typ,symbol,volume,entry,stop)
    raw_reward=mt5.order_calc_profit(typ,symbol,volume,entry,target) if target>0 and ((direction=="BUY" and target>entry) or (direction=="SELL" and target<entry)) else None
    pip_size=0.01 if "JPY" in symbol[-6:] else (0.0001 if info.digits>=4 else info.point)
    per_pip=mt5.order_calc_profit(typ,symbol,volume,entry,entry+(pip_size if direction=="BUY" else -pip_size))
    if raw_risk is None or per_pip is None: raise RuntimeError(f"MT5 historical risk calculation failed: {mt5.last_error()}")
    spread_cost=abs(float(per_pip))*spread_pips;commission_cost=commission*volume
    risk=abs(float(raw_risk))+spread_cost+commission_cost
    reward=max(0.0,abs(float(raw_reward))-spread_cost-commission_cost) if raw_reward is not None else None
    return {"symbol":symbol,"direction":direction,"volume":volume,"entry":entry,"stopLoss":stop,"takeProfit":target or None,"currency":account()["currency"],"pipSize":pip_size,"point":float(info.point),"riskCash":risk,"rewardCash":reward,"riskReward":reward/risk if reward is not None and risk else None,"riskPips":abs(entry-stop)/pip_size+spread_pips,"rewardPips":abs(target-entry)/pip_size-spread_pips if target else None,"spreadPips":spread_pips,"commissionPerLot":commission,"quoteTime":datetime.now(timezone.utc).isoformat()}


def filling_policy(info):
    # symbol_info.filling_mode is a bitmask: FOK=1, IOC=2. The Python
    # package exposes ORDER_FILLING_* but does not expose SYMBOL_FILLING_*.
    if int(info.filling_mode) & 1:
        return mt5.ORDER_FILLING_FOK
    if int(info.filling_mode) & 2:
        return mt5.ORDER_FILLING_IOC
    raise ValueError(f"Broker reports no supported FOK or IOC fill policy (mode {info.filling_mode}).")


def send_market_order(preview):
    symbol=preview["symbol"]; info=mt5.symbol_info(symbol); tick=mt5.symbol_info_tick(symbol)
    buy=preview["direction"]=="BUY"; order_type=mt5.ORDER_TYPE_BUY if buy else mt5.ORDER_TYPE_SELL
    filling=filling_policy(info)
    request={"action":mt5.TRADE_ACTION_DEAL,"symbol":symbol,"volume":preview["volume"],"type":order_type,
             "price":tick.ask if buy else tick.bid,"sl":preview["stopLoss"],"tp":preview["takeProfit"],
             "deviation":20,"magic":260617,"comment":"MENTAPH IOR 1","type_time":mt5.ORDER_TIME_GTC,"type_filling":filling}
    try: check=mt5.order_check(request)
    except Exception as exc: return {"confirmed":False,"stage":"check","sent":False,"error":str(exc)}
    if check is None or check.retcode not in (0,mt5.TRADE_RETCODE_DONE):
        return {"confirmed":False,"stage":"check","sent":False,"retcode":getattr(check,"retcode",None),"comment":getattr(check,"comment",str(mt5.last_error()))}
    try: result=mt5.order_send(request)
    except Exception as exc: return {"confirmed":False,"stage":"send","outcomeUnknown":True,"error":str(exc)}
    if result is None: return {"confirmed":False,"stage":"send","outcomeUnknown":True,"error":str(mt5.last_error())}
    return {"confirmed":result.retcode in (mt5.TRADE_RETCODE_DONE,mt5.TRADE_RETCODE_DONE_PARTIAL),"stage":"send","retcode":result.retcode,
            "order":result.order,"deal":result.deal,"volume":result.volume,"price":result.price,"comment":result.comment}


def send_close(ticket, volume=None):
    p=close_preview(ticket,volume)
    positions=mt5.positions_get(ticket=int(ticket)); pos=positions[0]
    buy=pos.type==mt5.POSITION_TYPE_SELL
    tick=mt5.symbol_info_tick(pos.symbol)
    info=mt5.symbol_info(pos.symbol)
    filling=filling_policy(info)
    request={"action":mt5.TRADE_ACTION_DEAL,"symbol":pos.symbol,"position":pos.ticket,"volume":p["volume"],
             "type":mt5.ORDER_TYPE_BUY if buy else mt5.ORDER_TYPE_SELL,"price":tick.ask if buy else tick.bid,
             "deviation":20,"magic":260617,"comment":"MENTAPH IOR close","type_time":mt5.ORDER_TIME_GTC,"type_filling":filling}
    try: check=mt5.order_check(request)
    except Exception as exc: return {"confirmed":False,"stage":"check","sent":False,"error":str(exc)}
    if check is None or check.retcode not in (0,mt5.TRADE_RETCODE_DONE):
        return {"confirmed":False,"stage":"check","sent":False,"retcode":getattr(check,"retcode",None),"comment":getattr(check,"comment",str(mt5.last_error()))}
    try: result=mt5.order_send(request)
    except Exception as exc:return {"confirmed":False,"stage":"send","outcomeUnknown":True,"error":str(exc)}
    if result is None:return {"confirmed":False,"stage":"send","outcomeUnknown":True,"error":str(mt5.last_error())}
    return {"confirmed":result.retcode in (mt5.TRADE_RETCODE_DONE,mt5.TRADE_RETCODE_DONE_PARTIAL),"stage":"send","retcode":result.retcode,
            "order":result.order,"deal":result.deal,"volume":result.volume,"price":result.price,"comment":result.comment}


class Handler(BaseHTTPRequestHandler):
    def _send(self, status, data):
        body = json.dumps(data, separators=(",", ":")).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", "http://127.0.0.1:4173")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        route = urlparse(self.path)
        if route.path not in ("/status", "/overview", "/rates", "/live", "/quotes", "/symbols", "/calendar", "/analysis", "/depth", "/footprint"):
            return self._send(404, {"error": "Not found"})
        connected, error = initialize()
        if not connected:
            return self._send(503, {"connected": False, "error": error})
        try:
            info = account()
            if info is None:
                return self._send(503, {"connected": False, "error": f"account_info failed: {mt5.last_error()}"})
            if self.path == "/status":
                return self._send(200, {"connected": True, "account": info})
            if route.path=="/calendar":
                return self._send(200,calendar_feed())
            if route.path=="/analysis":
                symbol=parse_qs(route.query).get("symbol",[""])[0].strip()
                if not symbol or len(symbol)>32 or any(c not in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-" for c in symbol):
                    return self._send(400,{"error":"Enter a valid broker symbol."})
                return self._send(200,analysis_bundle(symbol))
            if route.path=="/rates":
                query=parse_qs(route.query)
                chart=chart_bars(query.get("symbol",[""])[0],query.get("timeframe",["M15"])[0].upper(),query.get("count",["200"])[0])
                return self._send(200,chart)
            if route.path=="/quotes":
                raw=parse_qs(route.query).get("symbols",[""])[0]
                symbols=list(dict.fromkeys(s.strip().upper() for s in raw.split(",") if s.strip()))[:30]
                if not symbols: return self._send(400,{"error":"Enter one or more broker symbols."})
                return self._send(200,live_quotes(symbols))
            if route.path=="/symbols":
                items=mt5.symbols_get()
                if items is None: return self._send(503,{"connected":False,"error":f"MT5 symbols_get failed: {mt5.last_error()}"})
                return self._send(200,{"connected":True,"symbols":[{"symbol":str(s.name),"description":str(s.description or ""),"path":str(s.path or ""),"digits":int(s.digits),"visible":bool(s.visible),"tradeMode":int(s.trade_mode)} for s in items]})
            if route.path=="/depth":
                symbol=parse_qs(route.query).get("symbol",[""])[0].strip()
                return self._send(200,market_depth(symbol))
            if route.path=="/footprint":
                query=parse_qs(route.query);symbol=query.get("symbol",[""])[0].strip();timeframe=query.get("timeframe",["M5"])[0].upper();count=query.get("count",["12"])[0]
                return self._send(200,footprint_data(symbol,timeframe,count))
            if route.path=="/live":
                symbol=parse_qs(route.query).get("symbol",[""])[0].strip()
                if not symbol or len(symbol)>32 or any(c not in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-" for c in symbol):
                    return self._send(400,{"error":"Enter a valid broker symbol."})
                tick=mt5.symbol_info_tick(symbol)
                if tick is None: return self._send(404,{"error":f"No MT5 quote is available for {symbol}."})
                symbol_info=mt5.symbol_info(symbol)
                acct=account()
                live_account={"currency":acct["currency"],"balance":acct["balance"],"equity":acct["equity"],"marginFree":acct["marginFree"]}
                quote={"symbol":symbol,"bid":float(tick.bid),"ask":float(tick.ask),"time":iso(tick.time),"digits":symbol_info.digits}
                return self._send(200,{"connected":True,"account":live_account,"positions":positions(),"orders":active_orders(),"quote":quote})
            days=int(parse_qs(route.query).get("days", ["3650"])[0])
            return self._send(200, {"connected": True, "account": info,
                                    "positions": positions(), "deals": deals(days)})
        except Exception as exc:
            return self._send(503, {"connected": False, "error": str(exc)})

    def do_POST(self):
        route=urlparse(self.path).path
        if route not in ("/order/preview","/order/send","/close/preview","/close/send","/position/preview","/position/send","/risk/calculate","/audit/calculate","/news-study"):
            return self._send(404,{"error":"Not found"})
        try:
            length=int(self.headers.get("Content-Length","0"))
            if length>(500000 if route=="/news-study" else 16000): return self._send(413,{"error":"Request too large"})
            data=json.loads(self.rfile.read(length) or b"{}")
            connected,error=initialize()
            if not connected:return self._send(503,{"error":error})
            if route=="/news-study":return self._send(200,news_market_study(data))
            if route=="/order/preview":
                preview=market_order_preview(data); ident=secrets.token_urlsafe(24)
                PREVIEWS[ident]=(time.monotonic()+60,"order",preview)
                return self._send(200,{"previewId":ident,**preview})
            if route=="/close/preview":
                preview=close_preview(data.get("ticket"),data.get("volume")); ident=secrets.token_urlsafe(24)
                PREVIEWS[ident]=(time.monotonic()+60,"close",preview)
                return self._send(200,{"previewId":ident,**preview})
            if route=="/position/preview":
                preview=modify_preview(data.get("ticket"),data.get("stopLoss")); ident=secrets.token_urlsafe(24)
                PREVIEWS[ident]=(time.monotonic()+60,"position",preview)
                return self._send(200,{"previewId":ident,**preview})
            if route=="/risk/calculate": return self._send(200,risk_calculation(data))
            if route=="/audit/calculate": return self._send(200,audit_calculation(data))
            ident=str(data.get("previewId","")); saved=PREVIEWS.pop(ident,None)
            expected="order" if route=="/order/send" else ("position" if route=="/position/send" else "close")
            if not saved or saved[0]<time.monotonic() or saved[1] != expected:
                return self._send(410,{"error":"Preview expired or was already used. Request a new preview."})
            result=send_market_order(saved[2]) if route=="/order/send" else (modify_position(saved[2]["ticket"],saved[2]["newStopLoss"]) if route=="/position/send" else send_close(saved[2]["ticket"],saved[2]["volume"]))
            return self._send(200,result)
        except (ValueError,TypeError,json.JSONDecodeError) as exc:
            details={"error":str(exc)}
            if route in ("/order/send","/close/send"): details.update({"stage":"prepare","sent":False})
            return self._send(400,details)
        except Exception as exc:
            return self._send(400 if route=="/order/send" else 503,{"error":str(exc),"stage":"prepare","sent":False})

    def log_message(self, fmt, *args):
        print(f"{self.address_string()} {fmt % args}")


if __name__ == "__main__":
    if not TERMINAL.is_file():
        raise SystemExit(f"MT5 terminal not found: {TERMINAL}")
    print(f"TITANFORGE MT5 local bridge listening on http://{HOST}:{PORT}")
    try:
        ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
    finally:
        mt5.shutdown()
