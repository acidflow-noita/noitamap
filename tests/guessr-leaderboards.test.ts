import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { scoreBoard } from '../workers/noitamap-guessr/src/scoreboards';
import type { BoardPage } from '../src/guessr/scoreboard-query';
import { playerColor } from '../src/guessr/player-color';
import { gameDatabase } from './helpers/guessr-database';

it('starts fresh across scopes and keeps early finishes and delayed uploads out of a warm board', async () => {
  const reset = Date.parse('2026-12-05T02:55:00Z');
  const { db, sqlite, close } = gameDatabase();
  try {
    for (const name of ['0002_stream_results','0005_stream_history','0006_stream_storage','0007_result_ownership',
      '0008_result_history_summaries','0012_player_colors','0014_stream_result_stats'])
      sqlite.exec(readFileSync('workers/noitamap-guessr/migrations/'+name+'.sql','utf8'));
    const insert = sqlite.prepare('INSERT INTO stream_results(id,owner,day,created_at,bytes,digest,result_json,host_id,host_verified_at) VALUES (?,?,?,?,?,?,?,?,?)');
    function result(id: string, completed: number, published: number) {
      const body = { id, finishedAt: completed, host:{id:'12',login:'host'}, scheduledRounds:3,
        players:[{id,name:id,score:9000,rank:1,rounds:[]}], rounds:[] };
      insert.run(id,'owner','2026-12-05',published,500,'digest',JSON.stringify(body),'12',published);
      sqlite.prepare('INSERT INTO stream_result_stats VALUES (?,3,?)').run(id, JSON.stringify([[id,id,9000,1,1,0,0,1]]));
    }
    const board = async (query: string, now: number, daily = false) => {
      const reply = await scoreBoard(db,new URL('https://test/board?' + query),daily,now);
      expect(reply.status).toBe(200);
      return (await reply.json() as BoardPage).rows.map(r => r.name);
    };
    result('old',reset-2,reset-2);
    expect(await board('',reset-1)).toEqual(['old']);
    expect(await board('',reset)).toEqual([]);
    result('late',reset-1,reset+1);
    result('new',reset,reset+1);
    for (const q of ['', 'channel=host', 'view=stats', 'channel=host&view=stats'])
      expect(await board(q,reset+61000)).toEqual(['new']);
    expect(sqlite.prepare('SELECT count(*) n FROM stream_results').get()?.n).toBe(3);

    sqlite.prepare("INSERT INTO challenges(id,day,title,opens_at,closes_at,reveal_at,bounds_json,round_seconds,enabled) VALUES ('d','2026-12-05','Daily',0,1,?,'{}',60,1)").run(reset);
    const attempt = sqlite.prepare("INSERT INTO attempts(id,user_id,challenge_id,display_name,started_at,round_started_at,next_round,score,completed_at) VALUES (?,?,'d',?,0,0,5,1000,?)");
    attempt.run('x','a','Old',reset-1); attempt.run('y','b','New',reset);
    for (const q of ['', 'view=stats']) expect(await board(q,reset+61001,true)).toEqual(['New']);
    expect(sqlite.prepare('SELECT count(*) n FROM attempts').get()?.n).toBe(2);
  } finally { close(); }
});

it('ranks published players by their whole round history across channels, including zeroes and renamed accounts', async () => {
  const { db, sqlite, close, calls } = gameDatabase();
  try {
    for (const name of ['0002_stream_results', '0005_stream_history', '0006_stream_storage',
      '0007_result_ownership', '0008_result_history_summaries', '0012_player_colors'])
      sqlite.exec(readFileSync('workers/noitamap-guessr/migrations/' + name + '.sql','utf8'));
    const insert = sqlite.prepare('INSERT INTO stream_results(id,owner,day,created_at,bytes,digest,result_json,result_gzip,host_id,host_verified_at) VALUES (?,?,?,?,?,?,?,?,?,?)');
    const one = { schema:1, id:'1', host:{ id:'12', login:'before', name:'Host' }, scheduledRounds:3, rounds:[{},{}],
      players:[{ id:'21', login:'old', name:'Old', rank:1, score:6000 }, { id:'22', login:'two', name:'Two', rank:2, score:0 }] };
    const bytes = JSON.stringify(one);
    insert.run('1','owner','day',1,bytes.length,'digest',JSON.stringify({storage:'gzip-json-v1', rawBytes:Buffer.byteLength(bytes), host:one.host}),gzipSync(bytes),'12',1);
    insert.run('2','owner','day',2,500,'digest',JSON.stringify({host:{login:'after'}, summary:{maximum:50000,standings:[['21','Renamed',1,20000],['22','Two',2,10000]]}}),null,'12',2);
    insert.run('3','other','day',3,500,'digest',JSON.stringify({host:{login:'elsewhere'}, scheduledRounds:5, rounds:[{}],
      players:[{id:'21',name:'Renamed',score:10000},{id:'23',name:'Three',score:10000,color:'#FFFFFF'}]}),null,'13',3);
    sqlite.prepare('INSERT INTO stream_player_colors VALUES (?,?,?)').run('21','#1E90FF',3);
    const get = async (query = '') => {
      const response = await scoreBoard(db,new URL('https://test/api/streams/leaderboard?' + query),false,10);
      expect(response.status).toBe(200);
      return await response.json() as BoardPage;
    };
    const global = await get();
    expect(global.rows).toEqual([
      {rank:1,name:'Renamed',playerId:'21',games:3,averageGame:12000,averageRound:2000,color:'#1E90FF'},
      {rank:1,name:'Three',playerId:'23',games:1,averageGame:10000,averageRound:2000,color:'#FFFFFF'},
      {rank:3,name:'Two',playerId:'22',games:2,averageGame:5000,averageRound:769.2,color:null}]);
    const before = calls();
    expect(await get()).toEqual(global);
    expect(calls()).toBe(before);
    expect((await get('sort=name&dir=desc')).rows.map(row => row.name)).toEqual(['Two','Three','Renamed']);
    expect((await get('sort=averageGame&dir=asc')).rows.map(row => row.rank)).toEqual([3,1,1]);
    expect((await get('sort=games')).rows.map(row => row.games)).toEqual([3,2,1]);
    expect((await get('channel=after')).rows[0]).toMatchObject({playerId:'21',games:2,averageGame:13000,averageRound:2000});
    expect((await get('channel=before')).rows).toEqual([]);
    expect((await get('page=2')).rows).toEqual([]);
    expect(sqlite.prepare('SELECT count(*) AS n FROM stream_result_history').get()?.n).toBe(1);
  } finally { close(); }
});

it('keeps private Daily identities and unrevealed results out of the averages', async () => {
  const { db, sqlite, close } = gameDatabase();
  try {
    const challenge = sqlite.prepare(`INSERT INTO challenges (id,day,title,opens_at,closes_at,reveal_at,bounds_json,round_seconds,enabled) VALUES (?,?,'Daily',0,10,?,'{}',60,1)`);
    challenge.run('a','2026-11-20',11);
    challenge.run('b','2026-11-21',30);
    const attempt = sqlite.prepare('INSERT INTO attempts(id,user_id,challenge_id,display_name,started_at,round_started_at,next_round,score,completed_at) VALUES (?,?,?,?,0,0,?,?,?)');
    attempt.run('one','private-user','a','Player',5,9000,10);
    attempt.run('two','private-user','b','Player',10,50000,20);
    attempt.run('unfinished','private-other','a','Other',1,4000,null);
    const url = new URL('https://test/api/leaderboard?period=all');
    const response = await scoreBoard(db,url,true,25);
    expect(await response.json()).toEqual({rows:[{name:'Player',games:1,rank:1,averageGame:9000,averageRound:1800}],more:false});
    expect((await scoreBoard(db,new URL(url+'&channel=other'),true,25)).status).toBe(400);
  } finally { close(); }
});

it('counts credited Daily perfects and unplayed rounds after quitting, once the challenge is revealed', async () => {
  const { db, sqlite, close } = gameDatabase();
  try {
    sqlite.exec(`INSERT INTO challenges(id,day,title,opens_at,closes_at,reveal_at,bounds_json,round_seconds,enabled)
      VALUES ('daily','2026-11-20','Daily',0,10,11,'{}',60,1);
      INSERT INTO attempts(id,user_id,challenge_id,display_name,started_at,round_started_at)
      VALUES ('attempt','private-id','daily','Player',0,0)`);
    const submit = sqlite.prepare(`INSERT INTO guesses(attempt_id,ordinal,request_id,request_hash,elapsed_ms,score,accepted_at)
      VALUES ('attempt',?,?,'hash',0,?,1)`);
    submit.run(0,'first',5000); submit.run(1,'second',4000);
    sqlite.exec("UPDATE attempts SET next_round=10,completed_at=2 WHERE id='attempt'");
    const url = new URL('https://test/api/leaderboard?view=stats&sort=perfectRounds');
    expect((await (await scoreBoard(db,url,true,5)).json() as BoardPage).rows).toEqual([]);
    const { rows } = await (await scoreBoard(db,url,true,70_000)).json() as BoardPage;
    expect(rows[0]).toMatchObject({name:'Player',perfectRounds:1,zeroRate:80,wins:null,beatStreamer:null});
    expect(rows[0]).not.toHaveProperty('playerId');
  } finally { close(); }
});

it('keeps an explicit white Twitch name and gives missing colors a stable presentation fallback', () => {
  expect(playerColor({id:'7',color:'#ffffff'})).toBe('#FFFFFF');
  const player = {id:'23'};
  expect(playerColor(player)).toMatch(/^#[\dA-F]{6}$/);
  expect(playerColor(player)).not.toBe('#FFFFFF');
  expect(playerColor({...player,color:'invalid'})).toBe(playerColor(player));
  expect(player).toEqual({id:'23'});
});

it('sorts all eligible players before taking a page and preserves their scoring ranks', async () => {
  const { db, sqlite, close } = gameDatabase();
  try {
    sqlite.exec("INSERT INTO challenges(id,day,title,opens_at,closes_at,reveal_at,bounds_json,round_seconds,enabled) VALUES ('a','2026-11-21','Daily',0,10,11,'{}',60,1)");
    const insert = sqlite.prepare("INSERT INTO attempts(id,user_id,challenge_id,display_name,started_at,round_started_at,next_round,score,completed_at) VALUES (?,?,'a',?,0,0,5,?,10)");
    for (let i = 0; i < 103; i++) {
      const id = String(i).padStart(3, '0');
      insert.run(id, id, i === 0 ? 'alpha' : 'Player ' + id, i);
    }
    const request = (query: string) => scoreBoard(db, new URL('https://test/api/leaderboard?' + query), true, 25);
    const first: BoardPage = await (await request('sort=name&dir=asc')).json();
    expect(first.rows[0]).toMatchObject({ name: 'alpha', rank: 103 });
    expect(first.rows).toHaveLength(100);
    expect(first.more).toBe(true);
    const second: BoardPage = await (await request('sort=name&dir=asc&page=2')).json();
    expect(second.rows.map(row => row.name)).toEqual(['Player 100', 'Player 101', 'Player 102']);
    expect(second.more).toBe(false);
    const descending: BoardPage = await (await request('sort=averageRound&dir=desc')).json();
    expect(descending.rows[0]).toMatchObject({ name: 'Player 102', rank: 1 });
    expect((await request('sort=constructor')).status).toBe(400);
    expect((await request('sort=name&dir=sideways')).status).toBe(400);
  } finally { close(); }
});

it('counts submitted games, shared wins, awarded perfects, streamer ties and scheduled zeroes in archived results', async () => {
  const { db, sqlite, close } = gameDatabase();
  try {
    for (const name of ['0002_stream_results','0005_stream_history','0006_stream_storage','0007_result_ownership',
      '0008_result_history_summaries','0012_player_colors','0014_stream_result_stats'])
      sqlite.exec(readFileSync('workers/noitamap-guessr/migrations/'+name+'.sql','utf8'));
    const person = (id:string,rank:number,points:number[]) => ({id,login:'p'+id,name:'P'+id,rank,
      score:points.reduce((a,b)=>a+b,0),rounds:points.map(score=>[score,0])});
    const host = {id:'10',login:'p10',name:'P10'};
    const insert=sqlite.prepare('INSERT INTO stream_results(id,owner,day,created_at,bytes,digest,result_json,result_gzip,host_id,host_verified_at) VALUES (?,?,?,?,?,?,?,?,?,?)');
    for (const [id, players, scheduledRounds] of [
      ['1',[person('10',1,[5000,0,0]),person('20',1,[5000,0,0]),person('30',3,[0,0,0]),person('40',3,[0,0,0])],3],
      ['2',[person('10',2,[200]),person('20',1,[5000])],1],
    ] as const) {
      const game={id,format:'compact-scores-v1',schema:1,host,scheduledRounds,rounds:[],players,positions:{'30':[[0,0]]}};
      const raw=JSON.stringify(game);
      insert.run(id,'owner','day',Number(id),raw.length,'digest',JSON.stringify({storage:'gzip-json-v1',rawBytes:Buffer.byteLength(raw),host}),gzipSync(raw),'10',Number(id));
    }
    const query=new URL('https://test/api/streams/leaderboard?view=stats&sort=wins');
    const data=await (await scoreBoard(db,query,false,100)).json() as BoardPage;
    expect(data.rows[0]).toMatchObject({playerId:'20',wins:2,eligibleGames:2,perfectRounds:2,beatStreamer:50,streamerTies:1,comparisons:2,zeroRate:50});
    expect(data.rows.find(p=>p.playerId==='10')).toMatchObject({wins:1,eligibleGames:2,perfectRounds:1,beatStreamer:null,comparisons:0,zeroRate:50});
    expect(data.rows.find(p=>p.playerId==='30')).toMatchObject({eligibleGames:1,zeroRate:100,beatStreamer:0});
    expect(data.rows.find(p=>p.playerId==='40')).toMatchObject({eligibleGames:0,zeroRate:100,beatStreamer:null});
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM stream_result_stats').get()?.n).toBe(2);
    sqlite.exec("DELETE FROM stream_results WHERE id='1'");
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM stream_result_stats').get()?.n).toBe(1);
    const remaining=await (await scoreBoard(db,query,false,70_000)).json() as BoardPage;
    expect(remaining.rows[0]).toMatchObject({wins:1,perfectRounds:1,zeroRate:0,beatStreamer:100});
  } finally { close(); }
});
