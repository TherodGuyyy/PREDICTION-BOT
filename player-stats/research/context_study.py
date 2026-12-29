"""Context study: what moves a player's numbers beyond his own average? Run from repo root with: python3 -I player-stats/research/context_study.py (see 2026-12-29 findings)."""
import json, datetime, collections, math, statistics as st
import sys
sys.path.insert(0,'..')
from nba_research import team_absence_load
a=json.load(open('../nba_games_archive.json'))
games=[g for g in a['games'] if g['kind']!='preseason' and g.get('players')]
games.sort(key=lambda g:(g['date'],g['id']))
HL=6
rows=[]
by_season=collections.defaultdict(list)
for g in games: by_season[g['season']].append(g)
for season,gs in by_season.items():
    pl=collections.defaultdict(list)       # pid -> [(date,min,pts,reb,ast)]
    team_hist=collections.defaultdict(list) # team -> player-row lists
    team_dates=collections.defaultdict(list)
    conceded=collections.defaultdict(list)  # team -> points allowed list
    for g in gs:
        d=datetime.date.fromisoformat(g['date'])
        margin=g['home_score']-g['away_score']
        for side,tid,oid,own,opp in (('home',g['home_team']['id'],g['visitor_team']['id'],g['home_score'],g['away_score']),('away',g['visitor_team']['id'],g['home_team']['id'],g['away_score'],g['home_score'])):
            roster=g['players'][side]
            load,absent=team_absence_load(team_hist[tid],roster)
            lastd=team_dates[tid][-1] if team_dates[tid] else None
            rest=(d-lastd).days if lastd else None
            opp_allowed=st.mean(conceded[oid][-10:]) if len(conceded[oid])>=5 else None
            lg=[x for x in rows if False]
            for r in roster:
                pid,mn,pts,reb,ast,started=r[:6]
                h=pl[pid]
                if len(h)>=8 and mn>=8:
                    last=h[-12:]
                    w=[0.5**((len(last)-1-i)/HL) for i in range(len(last))]
                    sw=sum(w)
                    proj={k:sum(wi*x[j] for wi,x in zip(w,last))/sw for k,j in (('min',1),('pts',2),('reb',3),('ast',4))}
                    rows.append(dict(pid=pid,home=side=='home',load=load,rest=rest,opp_allowed=opp_allowed,margin=abs(margin),started=started,proj=proj,
                      act={'min':mn,'pts':pts,'reb':reb,'ast':ast},ppg=proj['pts'],mpg=proj['min'],season=season,teammate_out=load>0))
            for r in roster:
                pl[r[0]].append((g['date'],r[1],r[2] or 0,r[3] or 0,r[4] or 0))
            team_hist[tid].append(roster); team_dates[tid].append(d); conceded[tid].append(opp)
print('player-games',len(rows))
def res(rs,k): return st.mean(r['act'][k]-r['proj'][k] for r in rs)
def show(label,rs):
    if len(rs)<30: return
    print(f"{label:34s} n={len(rs):5d}  min {res(rs,'min'):+.2f}  pts {res(rs,'pts'):+.2f}  reb {res(rs,'reb'):+.2f}  ast {res(rs,'ast'):+.2f}")
show('ALL',rows)
show('home',[r for r in rows if r['home']]); show('away',[r for r in rows if not r['home']])
print('\n-- rest days')
for lo,hi,l in ((0,1,'back-to-back (1 day)'),(2,2,'1 day off'),(3,4,'2-3 days off'),(5,99,'4+ days off')):
    show(l,[r for r in rows if r['rest'] is not None and lo<=r['rest']<=hi])
print('\n-- teammates absent (points of absent regulars)')
for lo,hi,l in ((0,0.01,'none'),(0.01,10,'bench-level out'),(10,20,'10-20 ppg out'),(20,200,'20+ ppg out')):
    show(l,[r for r in rows if lo<=r['load']<hi or (lo==0 and r['load']==0)] if lo==0 else [r for r in rows if lo<=r['load']<hi])
print(' ...for players averaging 15+ ppg when 20+ ppg teammate(s) out:')
show('stars, teammates out 20+',[r for r in rows if r['load']>=20 and r['ppg']>=15]); show('stars, nobody out',[r for r in rows if r['load']==0 and r['ppg']>=15])
show('role players (<10ppg), 20+ out',[r for r in rows if r['load']>=20 and r['ppg']<10]); show('role players, nobody out',[r for r in rows if r['load']==0 and r['ppg']<10])
print('\n-- opponent points allowed (last 10 games), vs league avg')
vals=[r['opp_allowed'] for r in rows if r['opp_allowed']]; q=st.quantiles(vals,n=5)
for i,(lo,hi) in enumerate(zip([0]+q,q+[999])): show(f'opp allows quintile {i+1}',[r for r in rows if r['opp_allowed'] and lo<=r['opp_allowed']<hi])
print('\n-- blowouts (final margin) starters minutes')
for lo,hi,l in ((0,6,'close (<=5)'),(6,13,'6-12'),(13,21,'13-20'),(21,99,'21+')):
    show(l+' starters',[r for r in rows if r['started'] and lo<=r['margin']<hi])
print('\n-- role: started vs bench'); show('starters',[r for r in rows if r['started']]); show('bench',[r for r in rows if not r['started']])
print('\n-- minutes spread (coefficient): share of games >=20% below projected minutes among starters')
s=[r for r in rows if r['started'] and r['mpg']>=25]; print(len(s), sum(1 for r in s if r['act']['min']<0.8*r['proj']['min'])/len(s))
