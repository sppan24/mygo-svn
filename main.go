package main

import (
	"log"

	"github.com/egoist/mygo"
)

func main() {
	svc, err := NewSVNService()
	if err != nil {
		log.Fatal(err)
	}
	mygo.Bind(svc)
	// 强制应用使用深色外观，系统菜单、标题栏与原生对话框同步为暗色
	mygo.Theme.SetSource(mygo.ThemeDark)

	mygo.App.WhenReady(func() {
		mygo.NewWindow(mygo.WindowOptions{
			Title:           "MygoSVN",
			Width:           1120,
			Height:          720,
			MinWidth:        820,
			MinHeight:       540,
			BackgroundColor: "#1e1e1e",
			StateKey:        "main",
			URL:             "/",
		})
	})
	if err := mygo.App.Run(); err != nil {
		log.Fatal(err)
	}
}
