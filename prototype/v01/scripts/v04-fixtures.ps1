param([Parameter(Mandatory=$true)][string]$OutputDirectory)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.IO.Compression
New-Item -ItemType Directory -Path "$OutputDirectory/甲","$OutputDirectory/乙" -Force | Out-Null
foreach($entry in @(@('甲',[System.Drawing.Color]::RoyalBlue),@('乙',[System.Drawing.Color]::OrangeRed))){
 $bmp=New-Object System.Drawing.Bitmap 12,8
 $g=[System.Drawing.Graphics]::FromImage($bmp);$g.Clear($entry[1]);$g.Dispose()
 $bmp.Save("$OutputDirectory/$($entry[0])/中文 图片 #1.png",[System.Drawing.Imaging.ImageFormat]::Png)
 if($entry[0] -eq '甲'){$bmp.Save("$OutputDirectory/照片 空格.jpg",[System.Drawing.Imaging.ImageFormat]::Jpeg)}
 $bmp.Dispose()
}
$file=[System.IO.File]::Open("$OutputDirectory/参考 文档.docx",[System.IO.FileMode]::CreateNew)
$zip=New-Object System.IO.Compression.ZipArchive($file,[System.IO.Compression.ZipArchiveMode]::Create)
$parts=@{
'[Content_Types].xml'='<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
'_rels/.rels'='<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
'word/document.xml'='<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>V04 测试附件</w:t></w:r></w:p></w:body></w:document>'
}
foreach($part in $parts.GetEnumerator()){$entry=$zip.CreateEntry($part.Key);$writer=New-Object System.IO.StreamWriter($entry.Open(),(New-Object System.Text.UTF8Encoding($false)));$writer.Write($part.Value);$writer.Dispose()}
$zip.Dispose();$file.Dispose()

