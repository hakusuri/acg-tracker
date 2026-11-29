import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { save } from '@tauri-apps/plugin-dialog';
import { writeTextFile } from '@tauri-apps/plugin-fs';
import GlassModal from '../components/GlassModal';
import PageHeader, { Icon } from '../components/PageHeader';
import EmptyState from '../components/EmptyState';
import { applyRepair, checkLibraryHealth, inspectHealthWork, previewRepair } from '../lib/health';
import type { HealthIssue, HealthReport, RepairPlan } from '../lib/health';
import { onWorksChanged } from '../lib/db';
import { CATEGORIES, CATEGORY_LABELS, SEASONS, SEASON_LABELS, STATUSES, STATUS_LABELS } from '../lib/constants';
import type { Work } from '../types';

const ISSUE_LABELS: Record<string,string>={title:'标题',category:'类别',status:'状态',year:'年份',season:'季度',progress:'进度格式',progress_exceeds_total:'进度与总量',count_unit:'进度单位',rating:'评分',date:'日期格式',date_order:'日期顺序',playtime:'游玩时长',missing_cover:'封面缺失',external_cover:'库外封面',source_id:'来源 ID',duplicate_source:'重复来源',foreign_key:'外键关联',detail_summary:'明细汇总',detail_unit:'明细单位',detail_item:'明细字段',detail_order:'明细顺序',series_order:'系列顺序',relation_cycle:'关联循环',recovery_payload:'恢复内容',pending_relation:'暂存关联',orphan_history:'历史关联',integrity:'数据库完整性'};
type Field = {key:string;label:string;number?:boolean;options?:Array<[string,string]>};
const fields: Field[]=[
  {key:'title',label:'标题'}, {key:'category',label:'类别',options:CATEGORIES.map(c=>[c,CATEGORY_LABELS[c]])}, {key:'status',label:'状态',options:STATUSES.map(s=>[s,STATUS_LABELS[s]])},
  {key:'year',label:'年份',number:true}, {key:'season',label:'季度',options:[['','未知'],...SEASONS.map(s=>[s,SEASON_LABELS[s]] as [string,string])]},
  {key:'count_unit',label:'进度单位',options:[['','按类别确定'],['episode','集'],['volume','卷'],['chapter','话'],['route','路线']]},
  {key:'current_count',label:'当前进度',number:true}, {key:'total_count',label:'总量',number:true}, {key:'rating',label:'来源评分',number:true}, {key:'my_rating',label:'个人评分',number:true},
  {key:'start_date',label:'开始日期'}, {key:'end_date',label:'结束日期'}, {key:'playtime_minutes',label:'游玩分钟数',number:true},
  {key:'cover_path',label:'本地封面路径'}, {key:'cover_url',label:'在线封面地址'}, {key:'bangumi_id',label:'Bangumi ID',number:true}, {key:'vndb_id',label:'VNDB ID'}, {key:'mal_id',label:'MAL ID',number:true}, {key:'anilist_id',label:'AniList ID',number:true},
];
const issueKey=(issue:HealthIssue)=>`${issue.code}:${issue.workId}:${issue.field}`;
const text=(value:unknown)=>value==null?'':String(value);
const display=(value:unknown)=>value==null?'未设置':typeof value==='string'?(value||'空白'):JSON.stringify(value);

export default function HealthPage() {
  const navigate=useNavigate(),formId=useId();
  const [report,setReport]=useState<HealthReport|null>(null),[scanning,setScanning]=useState(false),[error,setError]=useState(''),[stale,setStale]=useState(false);
  const [type,setType]=useState('all'),[search,setSearch]=useState(''),[limit,setLimit]=useState(50),[targets,setTargets]=useState<Record<string,string>>({});
  const [work,setWork]=useState<Work|null>(null),[values,setValues]=useState<Record<string,string>>({}),[plan,setPlan]=useState<RepairPlan|null>(null),[repairBusy,setRepairBusy]=useState(false),[repairError,setRepairError]=useState(''),[closeConfirm,setCloseConfirm]=useState(false);
  const request=useRef(0),inspectRequest=useRef(0),mounted=useRef(true);
  useEffect(()=>{mounted.current=true;const off=onWorksChanged(()=>setStale(true));return()=>{mounted.current=false;request.current++;inspectRequest.current++;off();};},[]);
  const scan=async()=>{
    const token=++request.current;inspectRequest.current++;setScanning(true);setError('');
    try {const result=await checkLibraryHealth();if(mounted.current&&token===request.current){setReport(result);setStale(false);setLimit(50);setTargets({});}}
    catch(e){if(mounted.current&&token===request.current)setError(String(e));}
    finally{if(mounted.current&&token===request.current)setScanning(false);}
  };
  const visible=useMemo(()=>report?.issues.filter(issue=>(type==='all'||issue.code===type)&&(!search.trim()||`${issue.title} ${issue.workId} ${issue.relatedWorkIds.join(' ')}`.toLowerCase().includes(search.trim().toLowerCase())))||[],[report,type,search]);
  const openEditor=async(issue:HealthIssue)=>{
    if(!report||issue.workId==null)return;
    const id=Number(targets[issueKey(issue)]||issue.workId);
    if(issue.relatedWorkIds.length&&!issue.relatedWorkIds.includes(id)){setError('请选择本组中需要核对的作品 ID');return;}
    const token=++inspectRequest.current;
    setError('');
    try {const current=await inspectHealthWork(id,report);if(!mounted.current||token!==inspectRequest.current)return;if(!current)throw Error('作品已不存在，请重新体检');setWork(current);setValues(Object.fromEntries(fields.map(f=>[f.key,text((current as unknown as Record<string,unknown>)[f.key])])));setPlan(null);setRepairError('');setCloseConfirm(false);}
    catch(e){if(mounted.current&&token===inspectRequest.current)setError(String(e));}
  };
  const dirty=!!work&&fields.some(f=>values[f.key]!==text((work as unknown as Record<string,unknown>)[f.key]));
  const close=()=>{if(repairBusy)return;if(dirty&&!closeConfirm){setCloseConfirm(true);return;}setWork(null);};
  const prepare=async()=>{
    if(!work)return;setRepairBusy(true);setRepairError('');
    try {
      const patch:Record<string,unknown>={};
      for(const field of fields){const value=values[field.key];const old=(work as unknown as Record<string,unknown>)[field.key];if(value===text(old))continue;
        if(field.number){if(value!==''&&!Number.isFinite(Number(value)))throw Error(`${field.label}需要填写数字`);patch[field.key]=value===''?null:Number(value);}
        else patch[field.key]=value===''&&['start_date','end_date','season','count_unit'].includes(field.key)?null:value;
      }
      const result=await previewRepair(work,patch);if(mounted.current)setPlan(result);
    } catch(e){if(mounted.current)setRepairError(String(e));}finally{if(mounted.current)setRepairBusy(false);}
  };
  const commit=async()=>{if(!work||!plan)return;setRepairBusy(true);setRepairError('');try{await applyRepair(work,plan);if(mounted.current){setWork(null);await scan();}}catch(e){if(mounted.current)setRepairError(String(e));}finally{if(mounted.current)setRepairBusy(false);}};
  const reloadWork=async()=>{
    if(!work||!report)return;setRepairBusy(true);
    try {const edits=Object.fromEntries(fields.filter(f=>values[f.key]!==text((work as unknown as Record<string,unknown>)[f.key])).map(f=>[f.key,values[f.key]]));const current=await inspectHealthWork(work.id,report);if(!current)throw Error('作品已不存在');if(mounted.current){setWork(current);setValues({...Object.fromEntries(fields.map(f=>[f.key,text((current as unknown as Record<string,unknown>)[f.key])])),...edits});setPlan(null);setRepairError('');}}
    catch(e){if(mounted.current)setRepairError(String(e));}finally{if(mounted.current)setRepairBusy(false);}
  };
  const exportReport=async()=>{if(!report)return;try{const file=await save({defaultPath:'ACG-资料库体检.json',filters:[{name:'JSON',extensions:['json']}]});if(file)await writeTextFile(file,JSON.stringify(report,null,2));}catch(e){setError(`导出失败：${String(e)}`);}};
  return <div className="page workspace-page health-page">
    <PageHeader icon="check" title="资料库健康检查" description="检查历史数据与本地资源，逐项核对后再决定如何处理。"><button className="btn ghost" onClick={()=>navigate('/settings?section=library')}>返回设置</button><button className="btn primary" onClick={()=>void scan()} disabled={scanning}>{scanning?'正在检查…':report?'重新检查':'开始检查'}</button></PageHeader>
    {error&&<div className="msg msg-error" role="alert">{error}</div>}
    {stale&&report&&<div className="msg" role="status">资料库内容已变化，当前显示上次检查的结果，请重新检查。</div>}
    {!report&&<EmptyState icon={<Icon name="check" size={28}/>} title="先了解资料库的当前情况" desc="检查不会修改数据。修复需先预览，确认后保留完整安全快照。"/>}
    {report&&<>
      <div className="health-summary glass"><div><strong>{report.works}</strong><span>部作品</span></div><div><strong>{report.issueCount}</strong><span>项待核对</span></div><div><strong>{report.integrityOk?'正常':'需检查'}</strong><span>数据库完整性</span></div><button className="btn ghost" onClick={()=>void exportReport()}>导出报告</button></div>
      <p className="health-note">检查时间：{new Date(report.checkedAt).toLocaleString('zh-CN')}。结果来自检查时的快照，原记录与文件均保留。</p>
      {report.truncated&&<div className="msg">问题较多，当前报告最多列出一万项；总数包含全部问题。可分批处理后重新检查。</div>}
      <div className="health-filters glass"><label>问题类型<select className="select" aria-label="体检问题类型" value={type} onChange={e=>{setType(e.target.value);setLimit(50);}}><option value="all">全部类型</option>{Object.entries(report.issueCounts).sort(([a],[b])=>a.localeCompare(b)).map(([code,count])=><option key={code} value={code}>{ISSUE_LABELS[code]||code} · {count}</option>)}</select></label><input className="input" aria-label="搜索体检作品" placeholder="搜索标题或作品 ID…" value={search} onChange={e=>{setSearch(e.target.value);setLimit(50);}}/></div>
      {!visible.length?<EmptyState icon={<Icon name="check" size={28}/>} title={report.issueCount?'没有符合条件的问题':'本次检查未发现问题'} desc={report.issueCount?'可以调整筛选条件。':'可继续正常使用，建议保留定期备份。'}/>:<div className="health-issues">{visible.slice(0,limit).map((issue,index)=><section className="health-issue glass" key={`${issue.code}-${issue.workId}-${issue.field}-${index}`}><div className="health-issue-main"><span className={`health-severity ${issue.severity}`}>{issue.severity==='error'?'需要处理':'待核对'}</span><h2>{issue.title}</h2><p>{issue.message}</p><small>{ISSUE_LABELS[issue.code]||issue.code}{issue.workId!=null?` · 作品 #${issue.workId}`:''}</small>{issue.relatedWorkIds.length>1&&<details><summary>关联 {issue.relatedWorkIds.length} 部作品</summary><p>{issue.relatedWorkIds.join('、')}</p><label>本次核对作品 ID<input className="input input-sm" type="number" value={targets[issueKey(issue)]||issue.workId||''} onChange={e=>setTargets(v=>({...v,[issueKey(issue)]:e.target.value}))}/></label></details>}</div>{issue.workId!=null&&<div className="health-issue-actions"><button className="btn ghost" onClick={()=>navigate(`/work/${Number(targets[issueKey(issue)]||issue.workId)}`)}>查看作品</button>{!['progress','relations','recovery'].includes(issue.field) && !issue.code.startsWith('detail_') && <button className="btn primary" onClick={()=>void openEditor(issue)}>核对并修复</button>}</div>}{issue.field==='series'&&<button className="btn ghost" onClick={()=>navigate('/series')}>查看系列</button>}{issue.field==='recovery'&&<button className="btn ghost" onClick={()=>navigate('/?panel=recovery')}>查看回收站与撤销</button>}</section>)}</div>}
      {visible.length>limit&&<div className="library-load-more"><button className="btn ghost" onClick={()=>setLimit(v=>v+50)}>继续显示 50 项</button></div>}
    </>}
    <GlassModal open={!!work} title={plan?'确认修复预览':'核对作品数据'} onClose={close} dismissible={!repairBusy} wide>
      {work&&<><p className="health-note">《{work.title}》 · 作品 #{work.id}。仅保存实际修改的字段。</p>{!plan?<div className="form-grid health-editor">{fields.map(field=><div className="field" key={field.key}><label htmlFor={`${formId}-${field.key}`}>{field.label}</label>{field.options?<select id={`${formId}-${field.key}`} className="select" value={values[field.key]} onChange={e=>setValues(v=>({...v,[field.key]:e.target.value}))}>{!field.options.some(([value])=>value===values[field.key])&&<option value={values[field.key]}>{values[field.key]||'未设置'}（历史值）</option>}{field.options.map(([value,label])=><option key={value} value={value}>{label}</option>)}</select>:<input id={`${formId}-${field.key}`} className="input" type={field.number?'number':'text'} step="any" value={values[field.key]} onChange={e=>setValues(v=>({...v,[field.key]:e.target.value}))}/>}</div>)}</div>:<><p>确认后将先创建完整安全快照，再应用以下变更；作品已被更新时会拒绝写入。</p><div className="health-preview"><table><thead><tr><th>字段</th><th>当前值</th><th>修改后</th></tr></thead><tbody>{plan.changes.map(change=><tr key={change.field}><th>{fields.find(f=>f.key===change.field)?.label||change.field}</th><td>{display(change.before)}</td><td>{display(change.after)}</td></tr>)}</tbody></table></div></>}
      {repairError&&<div className="msg msg-error" role="alert">{repairError}<button className="btn ghost" disabled={repairBusy} onClick={()=>void reloadWork()}>重新加载并保留本次修改</button></div>}
      {closeConfirm&&<div className="msg">放弃本次未保存的修复编辑？<button className="btn ghost" onClick={()=>setCloseConfirm(false)}>继续核对</button><button className="btn danger" onClick={()=>setWork(null)}>放弃并关闭</button></div>}
      <div className="modal-foot"><button className="btn ghost" onClick={()=>{if(plan)setPlan(null);else close();}} disabled={repairBusy}>{plan?'返回修改':'取消'}</button><button className="btn primary" onClick={()=>void(plan?commit():prepare())} disabled={repairBusy||(!plan&&!dirty)}>{repairBusy?'处理中…':plan?'确认修复':'预览修改'}</button></div></>}
    </GlassModal>
  </div>;
}
