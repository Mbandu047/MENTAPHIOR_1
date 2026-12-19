#property strict
#property version   "1.20"
#property description "Publishes the MT5 built-in economic calendar to the local Mentaphior dashboard. Read-only; it does not place trades."

input int RefreshSeconds = 60;
input int DaysAhead = 14;
input int HistoryDays = 1095;

string JsonEscape(const string value)
{
   string out="";
   for(int i=0;i<StringLen(value);i++)
   {
      ushort ch=StringGetCharacter(value,i);
      if(ch==34) out+="\\\"";
      else if(ch==92) out+="\\\\";
      else if(ch==10) out+="\\n";
      else if(ch==13) out+="\\r";
      else if(ch==9) out+="\\t";
      else out+=ShortToString(ch);
   }
   return out;
}

string UtcIso(const datetime value)
{
   MqlDateTime t; TimeToStruct(value,t);
   return StringFormat("%04d-%02d-%02dT%02d:%02d:%02dZ",t.year,t.mon,t.day,t.hour,t.min,t.sec);
}

string CalendarNumber(const long value)
{
   if(value==LONG_MIN) return "null";
   return DoubleToString((double)value/1000000.0,4);
}

bool PublishCalendar()
{
   datetime server_now=TimeTradeServer(), utc_now=TimeGMT();
   int server_offset=(int)(server_now-utc_now);
   MqlCalendarValue values[];
   datetime from=server_now-(datetime)MathMax(1,HistoryDays)*86400;
   datetime to=server_now+(datetime)MathMax(1,DaysAhead)*86400;
   int count=CalendarValueHistory(values,from,to);
   if(count<0)
   {
      PrintFormat("Mentaphior calendar query failed: %d",GetLastError());
      return false;
   }
   string json="{\"updatedAt\":\""+UtcIso(utc_now)+"\",\"events\":[";
   int written=0;
   for(int i=0;i<count;i++)
   {
      MqlCalendarEvent event;
      if(!CalendarEventById(values[i].event_id,event)) continue;
      MqlCalendarCountry country;
      if(!CalendarCountryById(event.country_id,country)) continue;
      if(written>0) json+=",";
      long event_utc=(long)values[i].time-(long)server_offset;
      string impact="LOW";
      if(event.importance==CALENDAR_IMPORTANCE_HIGH) impact="HIGH";
      else if(event.importance==CALENDAR_IMPORTANCE_MODERATE) impact="MEDIUM";
      json+="{\"id\":"+IntegerToString((long)values[i].event_id)+
            ",\"valueId\":"+IntegerToString((long)values[i].id)+
            ",\"time\":"+IntegerToString(event_utc)+
            ",\"when\":\""+UtcIso((datetime)event_utc)+"\""+
            ",\"period\":\""+UtcIso(values[i].period)+"\""+
            ",\"revision\":"+IntegerToString(values[i].revision)+
            ",\"event\":\""+JsonEscape(event.name)+"\""+
            ",\"currency\":\""+JsonEscape(country.currency)+"\""+
            ",\"country\":\""+JsonEscape(country.name)+"\""+
            ",\"impact\":\""+impact+"\""+
            ",\"actual\":"+CalendarNumber(values[i].actual_value)+
            ",\"forecast\":"+CalendarNumber(values[i].forecast_value)+
            ",\"previous\":"+CalendarNumber(values[i].prev_value)+
            ",\"revisedPrevious\":"+CalendarNumber(values[i].revised_prev_value)+"}";
      written++;
   }
   json+="]}";
   int file=FileOpen("MentaphiorCalendar.json",FILE_WRITE|FILE_TXT|FILE_COMMON|FILE_ANSI);
   if(file==INVALID_HANDLE)
   {
      PrintFormat("Mentaphior calendar file write failed: %d",GetLastError());
      return false;
   }
   FileWriteString(file,json);
   FileFlush(file);
   FileClose(file);
   return true;
}

int OnInit()
{
   EventSetTimer((int)MathMax(10,RefreshSeconds));
   PublishCalendar();
   return INIT_SUCCEEDED;
}

void OnDeinit(const int reason) { EventKillTimer(); }
void OnTimer() { PublishCalendar(); }
