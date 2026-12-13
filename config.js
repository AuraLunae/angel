// Supabase の Project URL と publishable(anon) key を入れる。空なら同期は無効（端末保存だけで動く）。
// ※ service_role キーは絶対にここへ入れない。
window.AKUMA_CONFIG={url:'https://ljowllihyetgvuugafam.supabase.co',key:'sb_publishable_lfvqV1MdT5eioPyLOnM36Q_a1EZGSV0'};

// 後継サイトへの引き継ぎ（handoff.js）。
//   show : true にすると、トップに引き継ぎの枠を出す。false の間は、ふだんの画面には何も出さない。
//          ただし、後継サイトのリンク（#handoff）から来た人には、show に関係なく自動で預けて、来たサイトへ返す。
//   to   : 後継サイトの受け取りページのURL。ここへ  #akuma-handoff=コード  を付けて戻す。何個でも書ける。空ならコードを表示するだけ。
//            1つ：  to:'https://…'
//            複数： to:['https://…','https://…']  または  to:[{url:'https://…',name:'Aサイト'},{url:'https://…',name:'Bサイト'}]
//   name : 画面に出す後継サイトの名前（to に名前を書かなかったときに使う）。
//   allow: 使わない（残しても害はない）。どのサイトから  #handoff=<戻り先URL>  で来ても、その戻り先へ自動でコードを付けて返す。
window.AKUMA_HANDOFF={show:false,to:[],name:'後継サイト',allow:[]};
