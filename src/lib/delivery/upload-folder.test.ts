import assert from 'node:assert/strict'
import { test } from 'node:test'
import { batchFolderNames, emptyBatchRename, previewBatchRename, uploadFolderPath, folderDropboxUrl, type FolderContext } from './upload-folder'
import type { UploadApproval } from './upload-approval'
const root='/production/2026/2646_Microsoft_Foundry/09_Outgoing/02_Delivery/111726'
const context=(names:string[]):FolderContext=>({folder:{folder_path:uploadFolderPath(`${root}/Web/video.mp4`)} as FolderContext['folder'],files:names.map((name,i)=>({id:String(i),state:'awaiting',source_path:`${root}/${name}`} as UploadApproval)),slots:[],dirty:[],legacy:[]})
test('folder key groups nested deliverables but separates projects, dates and outgoing kinds',()=>{
  assert.equal(uploadFolderPath(`${root}/Web/02_Accessibility/c.vtt`),root.toLowerCase())
  assert.equal(uploadFolderPath(`${root}/Broadcast/01_Video/edit.mov`),root.toLowerCase())
  assert.notEqual(uploadFolderPath(`${root}b/edit.mov`),root.toLowerCase())
  assert.equal(uploadFolderPath(root.replace('/111726','')+'/edit.mp4'),root.replace('/111726','').toLowerCase())
  assert.throws(()=>uploadFolderPath('/wrong/file.mp4'))
  assert.ok(folderDropboxUrl(root).includes('Ranger%20%26%20Fox'))
})
test('blank edits preserve detected names, spelling, capitalization and extension across subfolders',()=>{
  const c=context(['Web/hero.mp4','Web/Captions.vtt','Broadcast/hero.mp4','Web/previous.mov'])
  c.files[0].source_payload={ name: '111726/Web/Hero.MP4' }
  c.files[3].state='complete'
  assert.deepEqual(batchFolderNames(c,emptyBatchRename()),[
    {id:'2',name:'hero.mp4'},{id:'1',name:'Captions.vtt'},{id:'0',name:'Hero.MP4'},
  ])
})
test('prefix, suffix and literal replacement act on the stem only, with exact changed spans',()=>{
  const c=context(['Web/Old.[v1].[v1].VTT'])
  const edits={prefix:'R&F ',suffix:' Final',find:'[v1]',replacement:'$& v2'}
  const preview=previewBatchRename(c,edits)
  assert.equal(preview.error,undefined)
  assert.deepEqual(preview.rows[0].parts.filter(p=>p.changed).map(p=>p.text),['R&F ','$& v2','$& v2',' Final'])
  assert.deepEqual(batchFolderNames(c,edits),[{id:'0',name:'R&F Old.$& v2.$& v2 Final.VTT'}])
  assert.equal(batchFolderNames(c,{...emptyBatchRename(),find:'VTT',replacement:'MP4'})[0].name,'Old.[v1].[v1].VTT')
  assert.equal(batchFolderNames(c,{...emptyBatchRename(),find:'[v1]'})[0].name,'Old...VTT')
})
test('invalid names, same-parent duplicates and renames into a pending source fail closed',()=>{
  const c=context(['Web/Hero-temp.mp4','Web/Hero.mp4'])
  assert.throws(()=>batchFolderNames(c,{...emptyBatchRename(),find:'-temp'}),/share a name/)
  assert.throws(()=>batchFolderNames(context(['A.mp4','AA.mp4']),{...emptyBatchRename(),find:'A',replacement:'AA'}),/current name/)
  assert.throws(()=>batchFolderNames(c,{...emptyBatchRename(),replacement:'new'}),/text to replace/)
  assert.throws(()=>batchFolderNames(c,{...emptyBatchRename(),prefix:'../'}),/reserved characters/)
  assert.throws(()=>batchFolderNames(context(['a.mov']),{...emptyBatchRename(),find:'a'}),/filename/)
  assert.throws(()=>batchFolderNames(context(Array.from({length:501},(_,i)=>i+'.mp4')),emptyBatchRename()),/500 files/)
})
