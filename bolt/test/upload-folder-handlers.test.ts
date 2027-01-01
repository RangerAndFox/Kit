import { beforeEach, expect, it, vi } from 'vitest'
import type { App } from '@slack/bolt'
import type { FolderContext } from '../../src/lib/delivery/upload-folder'
import type { UploadApproval } from '../../src/lib/delivery/upload-approval'
const mocks=vi.hoisted(()=>({from:vi.fn(),rpc:vi.fn(),prepare:vi.fn(),authorize:vi.fn(),source:vi.fn(),sync:vi.fn()}))
vi.mock('../../src/lib/supabase/admin',()=>({createAdminClient:()=>({from:mocks.from})}))
vi.mock('../../src/lib/delivery/upload-folder-store',()=>({folderRpc:mocks.rpc,prepareUploadFolder:mocks.prepare}))
vi.mock('../../src/lib/delivery/upload-approval-store',()=>({assertUploadReviewer:mocks.authorize}))
vi.mock('../src/watchers/dropbox',()=>({verifyApprovalSource:mocks.source}))
vi.mock('../src/watchers/upload-folder-notices',()=>({syncUploadFolderNotices:mocks.sync}))
import { folderReviewModal, registerUploadFolderHandlers } from '../src/watchers/upload-folder-handlers'
const handlers=new Map<string,(p:Record<string,unknown>)=>Promise<void>>()
const client={views:{open:vi.fn(),update:vi.fn()},chat:{postMessage:vi.fn()}}
let context:FolderContext
beforeEach(()=>{
  vi.resetAllMocks();handlers.clear()
  context={folder:{id:'folder',workspace_id:'workspace',project_id:'project',folder_path:'/production/2026/2646_Microsoft_Foundry/09_outgoing/02_delivery/111726',generation:2,manifest:[],slack_channel_id:null,slack_message_ts:null},files:['ttml','vtt','txt'].map((ext,i)=>({id:`file${i}`,state:'awaiting',source_path:`${ext}/captions.${ext}`} as UploadApproval)),dirty:[],legacy:[],slots:[]}
  mocks.prepare.mockResolvedValue(context);mocks.authorize.mockResolvedValue(undefined);mocks.source.mockResolvedValue(true);mocks.rpc.mockResolvedValue(true)
  mocks.from.mockImplementation((table:string)=>{
    const q={select:()=>q,eq:()=>q,single:async()=>({data:table==='frame_upload_folder_reviews'?context.folder:{id:'workspace'},error:null})};return q
  })
  const register=(id:unknown,fn:unknown)=>{if(typeof id==='string')handlers.set(id,fn as (p:Record<string,unknown>)=>Promise<void>);else if(id instanceof RegExp)handlers.set(id.source.includes('page_')?'page':'folder_action',fn as (p:Record<string,unknown>)=>Promise<void>)}
  registerUploadFolderHandlers({action:register,view:register,client} as unknown as App)
})
const edits={prefix:'Client_',suffix:'_Final',find:'captions',replacement:'CC'}
const input={id:'folder',generation:2,form:'batch',edits}
const state=(selected=edits)=>({values:Object.fromEntries(Object.entries(selected).map(([key,value])=>[`folder_rename_${key}`,{kit_frame_folder_edit:{value}}]))})
it('a failed modal open reports the error privately rather than silently doing nothing',async()=>{
  client.views.open.mockRejectedValue(new Error('Slack trigger expired'))
  const ack=vi.fn()
  await handlers.get('folder_action')!({ack,body:{trigger_id:'trigger',team:{id:'TTEAM'},user:{id:'UPRODUCER'}},action:{action_id:'kit_frame_folder_review',value:JSON.stringify(input)},client})
  expect(ack).toHaveBeenCalledOnce()
  expect(client.chat.postMessage).toHaveBeenCalledWith(expect.objectContaining({channel:'UPRODUCER',text:expect.stringContaining('trigger expired')}))
  expect(mocks.rpc).not.toHaveBeenCalled()
})
it.each([101,216])('keeps one decision for %i files across preview pages',async n=>{
  context.files=Array.from({length:n},(_,i)=>({id:'id'+i,state:'awaiting',source_path:'web/captions'+i+'.vtt'} as UploadApproval))
  await handlers.get('page')!({ack:vi.fn(),body:{team:{id:'TTEAM'},user:{id:'UPRODUCER'},view:{id:'view',hash:'hash',callback_id:'kit_frame_folder_preview',private_metadata:JSON.stringify(input),state:state()}},action:{value:'1'},client})
  expect(JSON.stringify(client.views.update.mock.calls[0][0].view)).toContain('Files 21–40 of '+n)
  expect(mocks.rpc).not.toHaveBeenCalled()
  await confirm({page:1})
  expect(mocks.rpc).toHaveBeenCalledOnce()
  expect(mocks.rpc.mock.calls[0][1].p_names).toHaveLength(n)
  expect(mocks.source).toHaveBeenCalledTimes(n)
})
async function confirm(extra:Record<string,unknown>={}) {
  await handlers.get('kit_frame_folder_confirm')!({ack:vi.fn(),body:{team:{id:'TTEAM'},user:{id:'UPRODUCER'}},view:{id:'view',private_metadata:JSON.stringify({...input,...extra})},client})
}
it('verifies every source then queues the complete exact manifest with the authenticated actor',async()=>{
  await confirm()
  expect(mocks.source).toHaveBeenCalledTimes(3)
  expect(mocks.rpc).toHaveBeenCalledWith('decide_frame_upload_folder',expect.objectContaining({p_actor:'UPRODUCER',p_workspace:'workspace',p_generation:2,p_cancel:false,p_names:expect.arrayContaining([{id:'file0',name:'Client_CC_Final.ttml'}])}))
})
it('Cancel upload skips pending files with no provider reads',async()=>{
  await confirm({cancel:true})
  expect(mocks.source).not.toHaveBeenCalled()
  expect(mocks.rpc).toHaveBeenCalledWith('decide_frame_upload_folder',expect.objectContaining({p_cancel:true,p_names:[]}))
})
it('a changed member invalidates the entire approval, not just that file',async()=>{
  mocks.source.mockResolvedValueOnce(false)
  await confirm()
  expect(mocks.rpc).not.toHaveBeenCalled()
  expect(JSON.stringify(client.views.update.mock.calls)).toContain('nothing new was approved')
})
it('stale forms, unauthorized actors, and cross-workspace requests fail before provider access',async()=>{
  context.folder.generation=3;await confirm()
  expect(mocks.source).not.toHaveBeenCalled();expect(mocks.rpc).not.toHaveBeenCalled()
  context.folder.generation=2;mocks.authorize.mockRejectedValue(new Error('not a reviewer'));await confirm()
  expect(mocks.source).not.toHaveBeenCalled();expect(mocks.rpc).not.toHaveBeenCalled()
  context.folder.workspace_id='other';mocks.authorize.mockReset();await confirm()
  expect(mocks.authorize).not.toHaveBeenCalled();expect(mocks.rpc).not.toHaveBeenCalled()
})
it('a losing concurrent confirmation does not refresh or claim success',async()=>{
  mocks.rpc.mockResolvedValue(false);await confirm()
  expect(mocks.sync).not.toHaveBeenCalled()
  expect(JSON.stringify(client.views.update.mock.calls)).toContain('Another reviewer decided this folder')
})
it('the editor pages through all 100 filenames and uses changes only for the display until confirmation',async()=>{
  context.files=Array.from({length:100},(_,i)=>({id:`id${i}`,state:'awaiting',source_path:`web/captions${i}.vtt`} as UploadApproval))
  const modal=folderReviewModal(context,edits)
  const blocks=JSON.stringify(modal.blocks)
  expect(blocks).not.toContain('captions99.vtt')
  expect(JSON.stringify(folderReviewModal(context,edits,4).blocks)).toContain('captions99.vtt')
  expect(blocks).toContain('"bold":true')
  expect(blocks).toContain('green_circle')
  expect(modal.blocks.filter(block=>block.type==='input')).toHaveLength(4)
  expect(mocks.rpc).not.toHaveBeenCalled()
})
it('live typing uses the newest field value, preserves other fields and supplies the Slack view hash',async()=>{
  await handlers.get('kit_frame_folder_edit')!({ack:vi.fn(),body:{team:{id:'TTEAM'},user:{id:'UPRODUCER'},view:{id:'view',hash:'view-hash',callback_id:'kit_frame_folder_preview',private_metadata:JSON.stringify(input),state:state()}},action:{type:'plain_text_input',block_id:'folder_rename_prefix',value:'Updated_'},client})
  const request=client.views.update.mock.calls.at(-1)?.[0]
  expect(request.hash).toBe('view-hash')
  expect(JSON.stringify(request.view.blocks)).toContain('Updated_')
  expect(JSON.stringify(request.view.blocks)).toContain('_Final')
  expect(mocks.source).not.toHaveBeenCalled()
  expect(mocks.rpc).not.toHaveBeenCalled()
})
it('Continue shows exactly the submitted edits and Go back restores them, without queuing',async()=>{
  const body={team:{id:'TTEAM'},user:{id:'UPRODUCER'}}
  await handlers.get('kit_frame_folder_preview')!({ack:vi.fn(),body,view:{id:'view',state:state(),private_metadata:JSON.stringify(input)},client})
  const review=client.views.update.mock.calls.at(-1)?.[0].view
  expect(review.callback_id).toBe('kit_frame_folder_confirm')
  expect(JSON.parse(review.private_metadata).edits).toEqual(edits)
  expect(JSON.stringify(review.blocks)).toContain('green_circle')
  await handlers.get('kit_frame_folder_back')!({ack:vi.fn(),body:{...body,view:{id:'view',private_metadata:review.private_metadata}},client})
  const editor=client.views.update.mock.calls.at(-1)?.[0].view
  expect(editor.callback_id).toBe('kit_frame_folder_preview')
  expect(JSON.stringify(editor.blocks)).toContain('"initial_value":"Client_"')
  expect(mocks.rpc).not.toHaveBeenCalled()
})
it('invalid batch edits block confirmation, and pre-release forms require a fresh preview',async()=>{
  await confirm({edits:{...edits,prefix:'../'}})
  await confirm({edits:undefined,base:'R&F_Example_Project',date:'121526'})
  expect(mocks.source).not.toHaveBeenCalled()
  expect(mocks.rpc).not.toHaveBeenCalled()
})
const press=(action_id:string,action:Record<string,unknown>)=>handlers.get('folder_action')!({ack:vi.fn(),body:{trigger_id:'trigger',team:{id:'TTEAM'},user:{id:'UPRODUCER'}},action:{action_id,...action},client})
it('Send goes straight to the final check with the names unchanged, and uploads nothing yet',async()=>{
  client.views.open.mockResolvedValue({view:{id:'view'}})
  await press('kit_frame_folder_send',{type:'button',value:JSON.stringify({id:'folder',generation:2})})
  const view=client.views.update.mock.calls.at(-1)?.[0].view
  expect(view.callback_id).toBe('kit_frame_folder_confirm')
  expect(JSON.parse(view.private_metadata).edits).toEqual({prefix:'',suffix:'',find:'',replacement:''})
  expect(JSON.stringify(view)).toContain('finished rendering')
  expect(mocks.rpc).not.toHaveBeenCalled()
})
it('the overflow choice asks before leaving the files unsent',async()=>{
  client.views.open.mockResolvedValue({view:{id:'view'}})
  await press('kit_frame_folder_more',{type:'overflow',selected_option:{value:JSON.stringify({id:'folder',generation:2})}})
  const view=client.views.update.mock.calls.at(-1)?.[0].view
  expect(JSON.parse(view.private_metadata).cancel).toBe(true)
  expect(mocks.rpc).not.toHaveBeenCalled()
})
