using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Shapes;
using System.Windows.Threading;
using WinScreen = System.Windows.Forms.Screen;

// Native desktop activity. WPF composites real alpha; no color key, mouse hooks or input injection.
public static class PromActivity {
 [StructLayout(LayoutKind.Sequential)] struct Rect { public int L,T,R,B; }
 [StructLayout(LayoutKind.Sequential)] struct Pt { public int X,Y; }
 [DllImport("user32")] static extern bool GetWindowRect(IntPtr h,out Rect r);
 [DllImport("dwmapi")] static extern int DwmGetWindowAttribute(IntPtr h,int attr,out Rect r,int size);
 [DllImport("user32")] static extern IntPtr GetForegroundWindow();
 [DllImport("user32")] static extern bool IsIconic(IntPtr h);
 [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr h,out int pid);
 [DllImport("user32",CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h,StringBuilder b,int n);
 [DllImport("user32")] static extern IntPtr WindowFromPoint(Pt p);
 [DllImport("user32")] static extern IntPtr GetAncestor(IntPtr h,uint flags);
 [DllImport("user32")] static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
 [DllImport("user32")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
 [DllImport("user32")] static extern int GetWindowLong(IntPtr h,int n);
 [DllImport("user32")] static extern int SetWindowLong(IntPtr h,int n,int v);
 [DllImport("user32")] static extern uint GetDpiForWindow(IntPtr h);
 [DllImport("user32")] static extern bool SetWindowPos(IntPtr h,IntPtr z,int x,int y,int w,int ht,uint flags);
 static Window pill,frame; static IntPtr ph,fh,target; static TextBlock title,mode; static Button action; static Border outline; static Canvas canvas; static Path arrow,wordmark;
 static bool paused; static string app,lane; static Pt? point; static DateTime until;
  static readonly SolidColorBrush panel=new SolidColorBrush(),raised=new SolidColorBrush(),text=new SolidColorBrush(),muted=new SolidColorBrush(),accent=new SolidColorBrush(),edge=new SolidColorBrush();
  static readonly LinearGradientBrush rim=new LinearGradientBrush{StartPoint=new Point(0,0),EndPoint=new Point(.8,1)};
  static readonly System.Windows.Media.Effects.DropShadowEffect halo=new System.Windows.Media.Effects.DropShadowEffect{ShadowDepth=0,BlurRadius=4,Opacity=.52};
  static string paletteKey; static DateTime nextPalette;
  static string Profile(){return Environment.GetEnvironmentVariable("PROMETHEUS_ELECTRON_DATA_DIR")??Environment.GetEnvironmentVariable("PROMETHEUS_INSTANCE_DATA_DIR")??System.IO.Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),"Prometheus");}
  static Color Blend(Color a,Color b,double t){return Color.FromRgb((byte)Math.Round(a.R*(1-t)+b.R*t),(byte)Math.Round(a.G*(1-t)+b.G*t),(byte)Math.Round(a.B*(1-t)+b.B*t));}
  static void Palette(){if(DateTime.UtcNow<nextPalette)return;nextPalette=DateTime.UtcNow.AddMilliseconds(500);string s="#0b0b0a #151411 #f2ebdd #aaa294 #d6b75e #423a24";try{var f=new System.IO.FileInfo(System.IO.Path.Combine(Profile(),"desktop-activity.palette"));if(f.Exists && f.Length==47){var v=System.IO.File.ReadAllText(f.FullName);if(System.Text.RegularExpressions.Regex.IsMatch(v,@"\A#[0-9a-fA-F]{6}( #[0-9a-fA-F]{6}){5}\z"))s=v;}}catch(System.IO.IOException){}catch(UnauthorizedAccessException){}bool hc=SystemParameters.HighContrast;if(paletteKey==s+hc)return;paletteKey=s+hc;var vls=s.Split(' ');var colors=new SolidColorBrush[]{panel,raised,text,muted,accent,edge};var sys=new Color[]{SystemColors.WindowColor,SystemColors.ControlColor,SystemColors.WindowTextColor,SystemColors.WindowTextColor,SystemColors.HighlightColor,SystemColors.WindowTextColor};for(int i=0;i<6;i++)colors[i].Color=hc?sys[i]:(Color)ColorConverter.ConvertFromString(vls[i]);Color a=accent.Color;rim.GradientStops.Clear();rim.GradientStops.Add(new GradientStop(Blend(a,Colors.White,.35),0));rim.GradientStops.Add(new GradientStop(a,.45));rim.GradientStops.Add(new GradientStop(Blend(a,Colors.Black,.24),.72));rim.GradientStops.Add(new GradientStop(Blend(a,Colors.White,.25),1));halo.Color=a;halo.Opacity=hc?0:.52;}
 static Window Surface(string name,bool pass,out IntPtr hwnd){var w=new Window{Title=name,WindowStyle=WindowStyle.None,ResizeMode=ResizeMode.NoResize,AllowsTransparency=true,Background=Brushes.Transparent,ShowInTaskbar=false,ShowActivated=false,Focusable=false,Topmost=true,Width=1,Height=1,FontFamily=SystemFonts.MessageFontFamily};hwnd=new WindowInteropHelper(w).EnsureHandle();SetWindowLong(hwnd,-20,GetWindowLong(hwnd,-20)|0x08000080|(pass?32:0));HwndSource.FromHwnd(hwnd).AddHook(NoActivate);return w;}
 static IntPtr NoActivate(IntPtr h,int msg,IntPtr wp,IntPtr lp,ref bool handled){if(msg==0x21){handled=true;return new IntPtr(3);}return IntPtr.Zero;}
 static TextBlock Label(double size,Brush ink){return new TextBlock{FontSize=size,Foreground=ink,VerticalAlignment=VerticalAlignment.Center,TextTrimming=TextTrimming.CharacterEllipsis,TextWrapping=TextWrapping.NoWrap};}
 static Thickness gap(double n){return new Thickness(n,0,0,0);}
 static void Build(){Palette();pill=Surface("Prometheus computer activity",false,out ph);frame=Surface("Prometheus target",true,out fh);
  var row=new StackPanel{Orientation=Orientation.Horizontal,Margin=new Thickness(15,0,5,0)};row.Children.Add(new Ellipse{Width=6,Height=6,Fill=accent,VerticalAlignment=VerticalAlignment.Center});
  title=Label(13,text);title.FontWeight=FontWeights.SemiBold;title.Margin=gap(8);title.MaxWidth=256;row.Children.Add(title);mode=Label(12,muted);mode.Margin=gap(12);row.Children.Add(mode);
  action=new Button{Height=28,MinWidth=56,Padding=new Thickness(12,0,12,0),Margin=gap(12),Foreground=text,Background=raised,FontSize=12,Focusable=false,VerticalContentAlignment=VerticalAlignment.Center,HorizontalContentAlignment=HorizontalAlignment.Center};
  var shape=new FrameworkElementFactory(typeof(Border));shape.SetValue(Border.CornerRadiusProperty,new CornerRadius(14));shape.SetBinding(Border.BackgroundProperty,new System.Windows.Data.Binding("Background"){RelativeSource=System.Windows.Data.RelativeSource.TemplatedParent});var label=new FrameworkElementFactory(typeof(ContentPresenter));label.SetValue(FrameworkElement.HorizontalAlignmentProperty,HorizontalAlignment.Center);label.SetValue(FrameworkElement.VerticalAlignmentProperty,VerticalAlignment.Center);shape.AppendChild(label);action.Template=new ControlTemplate(typeof(Button)){VisualTree=shape};action.MouseEnter+=delegate{action.Background=edge;};action.MouseLeave+=delegate{action.Background=raised;};action.Click+=delegate{paused=!paused;until=DateTime.UtcNow;Refresh();};row.Children.Add(action);
  pill.Content=new Border{Height=40,Background=panel,BorderBrush=edge,BorderThickness=new Thickness(1),CornerRadius=new CornerRadius(20),Child=row};
  canvas=new Canvas{ClipToBounds=true};outline=new Border{BorderBrush=accent,BorderThickness=new Thickness(1),Opacity=.72,CornerRadius=new CornerRadius(8)};canvas.Children.Add(outline);
  // The first vertex is the click hotspot. A contrast keyline keeps the gold silhouette readable on light keys.
  arrow=new Path{Data=Geometry.Parse("M 0,0 L .9,20 L 5.55,15.5 L 9.2,23.2 L 13.1,21.35 L 9.55,13.95 L 16.05,13.9 Z"),Effect=halo,Fill=raised,Stroke=rim,StrokeThickness=1.6,StrokeLineJoin=PenLineJoin.Round};canvas.Children.Add(arrow);
   var letters=new FormattedText("Prom",System.Globalization.CultureInfo.InvariantCulture,FlowDirection.LeftToRight,new Typeface(new FontFamily("Segoe UI"),FontStyles.Normal,FontWeight.FromOpenTypeWeight(650),FontStretches.Normal),12.5,text,VisualTreeHelper.GetDpi(frame).PixelsPerDip).BuildGeometry(new Point(0,0));
   wordmark=new Path{Data=letters,Fill=text,Effect=halo,Stroke=raised,StrokeThickness=1.6,StrokeLineJoin=PenLineJoin.Round};canvas.Children.Add(wordmark);
   // Refill over the contrast stroke so the letter stems stay crisp on light and dark surfaces.
   var fill=new Path{Data=letters,Fill=wordmark.Fill,Stroke=accent,StrokeThickness=.35};canvas.Children.Add(fill);wordmark.Tag=fill;frame.Content=canvas;}
 static string AppName(){if(target==IntPtr.Zero)return lane=="Browser"?"the browser":"this desktop";try{int pid;GetWindowThreadProcessId(target,out pid);using(var p=Process.GetProcessById(pid)){string n=p.ProcessName;switch(n.ToLowerInvariant()){case "applicationframehost":var t=new StringBuilder(128);GetWindowText(target,t,t.Capacity);return t.ToString()=="Calculator"?"Calculator":"this window";case "calculatorapp":return "Calculator";case "msedge":return "Edge";case "chrome":return "Chrome";case "notepad":return "Notepad";default:return n;}}}catch{return "this window";}}
 static void Place(Window w,IntPtr h,int x,int y,int width,int height){Rect r;if(!GetWindowRect(h,out r)||r.L!=x||r.T!=y||r.R-r.L!=width||r.B-r.T!=height)SetWindowPos(h,IntPtr.Zero,x,y,width,height,0x14);if(!w.IsVisible){w.Show();SetWindowPos(h,IntPtr.Zero,x,y,width,height,0x14);}}
 static void Refresh(){if(!paused&&DateTime.UtcNow>=until){if(pill.IsVisible)pill.Hide();if(frame.IsVisible)frame.Hide();return;}Palette();IntPtr fg=GetForegroundWindow();IntPtr anchor=target==IntPtr.Zero?fg:target;double scale=Math.Max(96u,GetDpiForWindow(anchor))/96.0;Rect r=new Rect();bool draw=!paused&&target!=IntPtr.Zero&&(fg==target||point.HasValue)&&!IsIconic(target)&&(DwmGetWindowAttribute(target,9,out r,16)==0||GetWindowRect(target,out r));if(draw&&point.HasValue){var hit=GetAncestor(WindowFromPoint(point.Value),2);draw=hit==target||hit==fh;}
  if(draw){outline.Width=(r.R-r.L)/scale;outline.Height=(r.B-r.T)/scale;arrow.Visibility=point.HasValue?Visibility.Visible:Visibility.Hidden;var fill=(Path)wordmark.Tag;wordmark.Visibility=fill.Visibility=arrow.Visibility;if(point.HasValue){double x=(point.Value.X-r.L)/scale,y=(point.Value.Y-r.T)/scale;Glide(x,y);Canvas.SetLeft(arrow,x);Canvas.SetTop(arrow,y);double tx=x+20.5; // Keep the wordmark on the right, even beside the target window's edge.
    int extra=(int)Math.Ceiling((tx+wordmark.Data.Bounds.Right+4-outline.Width)*scale);r.R+=Math.Min(Math.Max(0,extra),Math.Max(0,WinScreen.FromHandle(anchor).Bounds.Right-r.R));double ty=y+29<=outline.Height?y+12:Math.Max(0,y-16);Canvas.SetLeft(wordmark,tx);Canvas.SetLeft(fill,tx);Canvas.SetTop(wordmark,ty);Canvas.SetTop(fill,ty);}Place(frame,fh,r.L,r.T,r.R-r.L,r.B-r.T);}else {motionRoot=IntPtr.Zero;if(frame.IsVisible)frame.Hide();}
  title.Text=paused?"Prometheus paused":"Prometheus is using "+app;mode.Text=lane=="Foreground"?"Real mouse / keyboard":lane=="Accessibility"?"":lane;mode.Visibility=paused||mode.Text==""?Visibility.Collapsed:Visibility.Visible;action.Content=paused?"Resume":"Stop";AutomationProperties.SetName(action,(paused?"Resume":"Stop")+" Prometheus input");var content=(Border)pill.Content;content.Measure(new Size(double.PositiveInfinity,40));var work=WinScreen.FromHandle(anchor).WorkingArea;int width=(int)Math.Ceiling(content.DesiredSize.Width*scale);Place(pill,ph,work.Left+(work.Width-width)/2,work.Top+(int)(12*scale),width,(int)Math.Round(40*scale));}
 static IntPtr motionRoot; static double lastX,lastY; static readonly TranslateTransform travel=new TranslateTransform();
 static void Glide(double x,double y){
  if(motionRoot==target && x==lastX && y==lastY)return;
  var fill=(Path)wordmark.Tag; arrow.RenderTransform=wordmark.RenderTransform=fill.RenderTransform=travel;
  double dx=motionRoot==target&&frame.IsVisible?lastX+travel.X-x:0,dy=motionRoot==target&&frame.IsVisible?lastY+travel.Y-y:0;
  motionRoot=target;lastX=x;lastY=y;var len=Math.Sqrt(dx*dx+dy*dy);
  travel.BeginAnimation(TranslateTransform.XProperty,null);travel.BeginAnimation(TranslateTransform.YProperty,null);
  if(!SystemParameters.ClientAreaAnimation||len<2)return;
  var ms=Math.Min(980,330+len*.72);var bend=Math.Min(18,len*.065)/len;
  Action<DependencyProperty,double,double> axis=(prop,dist,arc)=>{var a=new System.Windows.Media.Animation.DoubleAnimationUsingKeyFrames{Duration=TimeSpan.FromMilliseconds(ms),FillBehavior=System.Windows.Media.Animation.FillBehavior.Stop};for(int i=0;i<=32;i++){double t=i/32.0,u=t*t*(3-2*t);a.KeyFrames.Add(new System.Windows.Media.Animation.LinearDoubleKeyFrame((1-u)*dist+4*u*(1-u)*arc,System.Windows.Media.Animation.KeyTime.FromPercent(t)));}travel.BeginAnimation(prop,a);};
  axis(TranslateTransform.XProperty,dx,-dy*bend);axis(TranslateTransform.YProperty,dy,dx*bend);
 }
 static void Reply(string s){Console.WriteLine(s);Console.Out.Flush();}
 static void Accept(string line){var a=line.Split('\t');if(a.Length!=5)return;try{if(paused){Reply(a[0]+" STOP");return;}lane=a[1];target=new IntPtr(long.Parse(a[2]));point=a[3]=="-"?(Pt?)null:new Pt{X=int.Parse(a[3]),Y=int.Parse(a[4])};app=AppName();until=DateTime.UtcNow.AddSeconds(4);Refresh();Reply(a[0]+" OK");}catch{Reply(a[0]+" ERROR");}}
 [STAThread] public static void Main(){Run();}
 public static void Run(){try{SetProcessDpiAwarenessContext(new IntPtr(-4));SetThreadDpiAwarenessContext(new IntPtr(-4));}catch{} Build();var d=Dispatcher.CurrentDispatcher;var timer=new DispatcherTimer{Interval=TimeSpan.FromMilliseconds(120)};timer.Tick+=delegate{Refresh();};timer.Start();var reader=new Thread(delegate(){string line;while((line=Console.ReadLine())!=null){string v=line;d.BeginInvoke(new Action(delegate{Accept(v);}));}d.BeginInvoke(new Action(delegate{timer.Stop();frame.Close();pill.Close();d.InvokeShutdown();}));});reader.IsBackground=true;reader.Start();Dispatcher.Run();}
}
