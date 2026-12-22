import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html=fs.readFileSync(path.join(root,'index.html'),'utf8');
const script=html.split('<script>').pop().split('</script>')[0];

function extractFunction(src, name){
  const start=src.indexOf(`function ${name}(`);
  if(start<0)throw new Error(`Missing function ${name}`);
  let i=src.indexOf('{', start);
  let depth=0;
  for(;i<src.length;i++){
    const ch=src[i];
    if(ch==='{')depth++;
    else if(ch==='}'){
      depth--;
      if(depth===0)return src.slice(start, i+1);
    }
  }
  throw new Error(`Unclosed function ${name}`);
}

const names=[
  'isTombstonedRecord',
  'isInventoryTombstoned',
  'inferAcceptedDriveIds',
  'collectProcessedDriveIds',
  'inventoryDriveIdSet',
  'filterInventoryList',
  'filterReviewList',
  'pendingReviewScanAction',
  'restoreAcceptedPending',
  'dedupeByDriveId',
  'mergePhotoRecord',
  'mergeReviewRecord',
  'mergeAdminPayload',
  'mergeNonAdminPayload',
  'markReviewProcessed',
  'markReviewDenied'
];

const context={
  photos:[],
  pending:[],
  techReview:[],
  deletedIds:new Set(),
  processedDriveIds:new Set(),
  console
};
vm.createContext(context);
vm.runInContext(names.map(n=>extractFunction(script,n)).join('\n\n'), context);

function reset(state={}){
  context.photos=(state.photos||[]).map(p=>({...p}));
  context.pending=(state.pending||[]).map(p=>({...p}));
  context.techReview=(state.techReview||[]).map(p=>({...p}));
  context.deletedIds=new Set(state.deletedIds||[]);
  context.processedDriveIds=new Set(state.processedDriveIds||[]);
}

function snapshot(){
  return {
    photos:context.photos.map(p=>({...p})),
    pending:context.pending.map(p=>({...p})),
    techReview:context.techReview.map(p=>({...p})),
    deletedIds:Array.from(context.deletedIds),
    processedDriveIds:Array.from(context.collectProcessedDriveIds(context.processedDriveIds, context.deletedIds, context.photos, context.pending))
  };
}

function acceptReview(id){
  const p=context.techReview.find(x=>x.id===id);
  assert.ok(p, 'review card missing');
  if(p.driveId&&context.photos.some(ph=>ph.driveId===p.driveId)){
    context.markReviewProcessed(p);
    return;
  }
  if(p.coords){
    context.photos.push({
      id:p.id,name:p.name,lat:p.coords.lat,lng:p.coords.lng,brand:p.brand,
      used:false,thumb:p.thumb,hash:p.hash||null,desc:p.desc||null,driveId:p.driveId||null,
      manual:false,market:p.market||'Unknown',locationHint:p.locationHint||null
    });
  }else{
    context.pending.push({
      id:p.id,name:p.name,brand:p.brand,thumb:p.thumb,hash:p.hash||null,desc:p.desc||null,
      driveId:p.driveId||null,locationHint:p.locationHint||null,market:p.market||null
    });
  }
  context.markReviewProcessed(p);
}

function denyReview(id){
  const p=context.techReview.find(x=>x.id===id);
  assert.ok(p, 'review card missing');
  context.markReviewDenied(p);
}

function reloadFromDrive(driveData, local=snapshot()){
  const deletedIds=new Set([...(driveData.deletedIds||[]),...(local.deletedIds||[])]);
  let processedDriveIds=context.collectProcessedDriveIds(
    [...(driveData.processedDriveIds||[]),...(local.processedDriveIds||[])],
    deletedIds,
    [...(driveData.photos||[]),...(local.photos||[])],
    [...(driveData.pending||[]),...(local.pending||[])]
  );
  const drivePhotos=context.filterInventoryList(driveData.photos||[], deletedIds);
  const driveIds=new Set(drivePhotos.map(p=>p.id));
  const driveDriveFileIds=new Set(drivePhotos.map(p=>p.driveId).filter(Boolean));
  const localOnly=(local.photos||[]).filter(p=>
    !driveIds.has(p.id)&&!driveDriveFileIds.has(p.driveId)&&!context.isInventoryTombstoned(p, deletedIds)
  );
  const allPinnedIds=new Set([...drivePhotos,...localOnly].map(p=>p.id));
  const allPinnedDriveIds=new Set([...drivePhotos,...localOnly].map(p=>p.driveId).filter(Boolean));
  const drivePending=driveData.pending||[];
  const localPendingOnly=(local.pending||[]).filter(p=>
    !drivePending.find(dp=>dp.id===p.id)&&
    !allPinnedIds.has(p.id)&&
    !allPinnedDriveIds.has(p.driveId)&&
    !context.isInventoryTombstoned(p, deletedIds)
  );
  const filteredDrivePending=drivePending.filter(p=>
    !allPinnedIds.has(p.id)&&
    !allPinnedDriveIds.has(p.driveId)&&
    !context.isInventoryTombstoned(p, deletedIds)
  );
  let pending=context.dedupeByDriveId([...filteredDrivePending, ...localPendingOnly]);
  const photos=context.dedupeByDriveId([...drivePhotos, ...localOnly]);
  processedDriveIds=context.collectProcessedDriveIds(processedDriveIds, deletedIds, photos, pending);
  const inventoryDriveIds=context.inventoryDriveIdSet(photos, pending);
  const driveTechReview=context.dedupeByDriveId(
    context.filterReviewList(driveData.techReview||[], deletedIds, processedDriveIds, inventoryDriveIds)
      .filter(p=>!allPinnedIds.has(p.id)&&!allPinnedDriveIds.has(p.driveId))
  );
  const driveReviewIds=new Set(driveTechReview.map(p=>p.id));
  const driveReviewDriveIds=new Set(driveTechReview.map(p=>p.driveId).filter(Boolean));
  const localTechReviewOnly=context.filterReviewList(local.techReview||[], deletedIds, processedDriveIds, inventoryDriveIds).filter(p=>
    !driveReviewIds.has(p.id)&&
    !(p.driveId&&driveReviewDriveIds.has(p.driveId))&&
    !allPinnedIds.has(p.id)&&!allPinnedDriveIds.has(p.driveId)
  );
  let techReview=context.dedupeByDriveId([...driveTechReview, ...localTechReviewOnly]);
  const restored=context.restoreAcceptedPending(pending, techReview, processedDriveIds, deletedIds, photos);
  pending=restored.pending;
  techReview=context.filterReviewList(restored.techReview, deletedIds, processedDriveIds, context.inventoryDriveIdSet(photos, pending));
  processedDriveIds=context.collectProcessedDriveIds(processedDriveIds, deletedIds, photos, pending);
  return {photos, pending, techReview, deletedIds:Array.from(deletedIds), processedDriveIds:Array.from(processedDriveIds)};
}

function scanPendingReviewFolder(state, driveFiles){
  const photos=state.photos.map(p=>({...p}));
  const pending=state.pending.map(p=>({...p}));
  const techReview=state.techReview.map(p=>({...p}));
  const deletedIds=new Set(state.deletedIds||[]);
  let processedDriveIds=context.collectProcessedDriveIds(state.processedDriveIds, deletedIds, photos, pending);
  const known=()=>new Set([...techReview,...photos,...pending].map(p=>p.driveId).filter(Boolean));
  for(const f of driveFiles){
    const action=context.pendingReviewScanAction(f.id, known(), deletedIds, processedDriveIds);
    if(action==='skip')continue;
    if(action==='restore-pending'){
      pending.push({id:'accepted-'+f.id,name:f.name,brand:'mosquito',thumb:null,driveId:f.id});
      continue;
    }
    techReview.push({
      id:'recovered-'+f.id,
      name:f.name,
      brand:'mosquito',
      driveId:f.id,
      submittedBy:'Unknown (recovered)'
    });
  }
  return {
    photos,
    pending:context.dedupeByDriveId(pending),
    techReview:context.dedupeByDriveId(techReview),
    deletedIds:Array.from(deletedIds),
    processedDriveIds:Array.from(processedDriveIds)
  };
}

function cycle(driveFiles){
  const saved=snapshot();
  const merged=context.mergeAdminPayload(saved, saved);
  const reloaded=reloadFromDrive(merged, saved);
  return scanPendingReviewFolder(reloaded, driveFiles);
}

const noGpsCard={
  id:'card-nogps',
  name:'mosquito-yard.jpg',
  brand:'mosquito',
  driveId:'drive-nogps',
  coords:null,
  submittedBy:'Tech'
};
const gpsCard={
  id:'card-gps',
  name:'lawn-front.jpg',
  brand:'lawn',
  driveId:'drive-gps',
  coords:{lat:35.1,lng:-86.2},
  submittedBy:'Tech'
};
const denyCard={
  id:'card-deny',
  name:'newage-blur.jpg',
  brand:'newage',
  driveId:'drive-deny',
  coords:null,
  submittedBy:'Tech'
};

let passed=0;
function test(name, fn){
  fn();
  passed++;
  console.log('ok', name);
}

test('accept without GPS stays in pending after save, reload, and scan', ()=>{
  reset({techReview:[noGpsCard]});
  acceptReview(noGpsCard.id);
  const after=cycle([{id:noGpsCard.driveId,name:noGpsCard.name}]);
  assert.equal(after.techReview.length, 0);
  assert.equal(after.pending.length, 1);
  assert.equal(after.pending[0].driveId, noGpsCard.driveId);
  assert.equal(after.photos.length, 0);
  assert.ok(after.deletedIds.includes(noGpsCard.id));
  assert.ok(!after.deletedIds.includes(noGpsCard.driveId));
  assert.ok(after.processedDriveIds.includes(noGpsCard.driveId));
});

test('accept with GPS stays on the map after save, reload, and scan', ()=>{
  reset({techReview:[gpsCard]});
  acceptReview(gpsCard.id);
  const after=cycle([{id:gpsCard.driveId,name:gpsCard.name}]);
  assert.equal(after.techReview.length, 0);
  assert.equal(after.pending.length, 0);
  assert.equal(after.photos.length, 1);
  assert.equal(after.photos[0].driveId, gpsCard.driveId);
  assert.ok(!after.deletedIds.includes(gpsCard.driveId));
});

test('deny still blocks the Drive file from returning to review', ()=>{
  reset({techReview:[denyCard]});
  denyReview(denyCard.id);
  const after=cycle([{id:denyCard.driveId,name:denyCard.name}]);
  assert.equal(after.techReview.length, 0);
  assert.equal(after.pending.length, 0);
  assert.equal(after.photos.length, 0);
  assert.ok(after.deletedIds.includes(denyCard.id));
  assert.ok(after.deletedIds.includes(denyCard.driveId));
});

test('already-affected pending card ids in deletedIds are kept and inferred', ()=>{
  const affected={
    photos:[],
    pending:[{id:noGpsCard.id,name:noGpsCard.name,brand:'mosquito',driveId:noGpsCard.driveId}],
    techReview:[],
    deletedIds:[noGpsCard.id]
  };
  const repaired=reloadFromDrive(affected, affected);
  const scanned=scanPendingReviewFolder(repaired, [{id:noGpsCard.driveId,name:noGpsCard.name}]);
  assert.equal(scanned.pending.length, 1);
  assert.equal(scanned.techReview.length, 0);
  assert.ok(scanned.processedDriveIds.includes(noGpsCard.driveId));
});

test('already-affected pinned photos are not hidden by reused review card ids', ()=>{
  const affected={
    photos:[{id:gpsCard.id,name:gpsCard.name,lat:35.1,lng:-86.2,brand:'lawn',driveId:gpsCard.driveId}],
    pending:[],
    techReview:[],
    deletedIds:[gpsCard.id]
  };
  const repaired=reloadFromDrive(affected, affected);
  assert.equal(repaired.photos.length, 1);
  const scanned=scanPendingReviewFolder(repaired, [{id:gpsCard.driveId,name:gpsCard.name}]);
  assert.equal(scanned.photos.length, 1);
  assert.equal(scanned.techReview.length, 0);
});

test('removed map photos stay deleted', ()=>{
  reset({
    photos:[{id:'pin-1',name:'gone.jpg',lat:35,lng:-86,brand:'mosquito',driveId:'drive-gone'}],
    deletedIds:['pin-1','drive-gone']
  });
  const after=reloadFromDrive(snapshot(), snapshot());
  assert.equal(after.photos.length, 0);
});

test('admin merge keeps accepted pending photos whose card id is tombstoned', ()=>{
  const local={
    photos:[],
    pending:[{id:noGpsCard.id,name:noGpsCard.name,brand:'mosquito',driveId:noGpsCard.driveId}],
    techReview:[],
    deletedIds:[noGpsCard.id],
    processedDriveIds:[noGpsCard.driveId]
  };
  const merged=context.mergeAdminPayload(local, local);
  assert.equal(merged.pending.length, 1);
  assert.equal(merged.techReview.length, 0);
});

test('untracked Pending Review files still recover into techReview', ()=>{
  reset({techReview:[]});
  const scanned=scanPendingReviewFolder(snapshot(), [{id:'drive-new',name:'mosquito-new.jpg'}]);
  assert.equal(scanned.techReview.length, 1);
  assert.equal(scanned.techReview[0].submittedBy, 'Unknown (recovered)');
});

test('Drive-file dedupe still collapses duplicate review cards', ()=>{
  const duped=context.dedupeByDriveId([
    {id:'a',driveId:'same'},
    {id:'b',driveId:'same'}
  ]);
  assert.equal(duped.length, 1);
});

test('accepting one duplicate review card removes the other copy', ()=>{
  reset({techReview:[
    noGpsCard,
    {...noGpsCard,id:'card-nogps-copy'}
  ]});
  acceptReview(noGpsCard.id);
  assert.equal(context.techReview.length, 0);
  const after=cycle([{id:noGpsCard.driveId,name:noGpsCard.name}]);
  assert.equal(after.pending.length, 1);
  assert.equal(after.techReview.length, 0);
});

test('non-admin merge preserves processed Drive file ids', ()=>{
  const remote={
    photos:[],
    pending:[{id:noGpsCard.id,driveId:noGpsCard.driveId,name:noGpsCard.name}],
    techReview:[],
    deletedIds:[noGpsCard.id],
    processedDriveIds:[noGpsCard.driveId]
  };
  const merged=context.mergeNonAdminPayload({photos:[],pending:[],techReview:[]}, remote);
  assert.equal(merged.processedDriveIds.length, 1);
  assert.equal(merged.processedDriveIds[0], noGpsCard.driveId);
  assert.equal(merged.pending.length, 1);
});

test('a wiped accepted photo with a processed Drive id is restored to pending, not review', ()=>{
  const wiped={
    photos:[],
    pending:[],
    techReview:[],
    deletedIds:[noGpsCard.id],
    processedDriveIds:[noGpsCard.driveId]
  };
  const reloaded=reloadFromDrive(wiped, wiped);
  const scanned=scanPendingReviewFolder(reloaded, [{id:noGpsCard.driveId,name:noGpsCard.name}]);
  assert.equal(scanned.pending.length, 1);
  assert.equal(scanned.pending[0].driveId, noGpsCard.driveId);
  assert.equal(scanned.techReview.length, 0);
});

console.log(`\n${passed} tests passed`);
